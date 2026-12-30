import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { z } from "zod";
import { breakingChanges, readSnapshot } from "../../scripts/openapi.ts";
import {
  ANSWERS,
  CAPABILITIES_ANSWER,
  COLLECTIONS_ANSWER,
  ERROR_ANSWER,
  JOB_ANSWER,
} from "../../src/answers.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { findAcross } from "../../src/find-across.ts";
import { createKey, createSigningKeyPair } from "../../src/keys.ts";
import { LocalIndex } from "../../src/local.ts";
import { OPERATIONS } from "../../src/routes.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex } from "../../src/source.ts";
import { mintToken } from "../../src/token.ts";
import { compatible, packageVersion, VERSION_HEADER } from "../../src/version.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const fields = { state: "string" } as const;
const shown = [{ field: "state", op: "=" as const, value: "shown" }];
const NOTE = "A red lantern on the porch.";

async function open(t: TestContext) {
  const dir = await tempDir("wire-contract");
  const blobs = join(dir, "blobs");
  await mkdir(join(blobs, "sha256"), { recursive: true });
  await writeFile(join(blobs, "sha256", sha256Hex(NOTE)), NOTE);
  const local = async (collection: string, embedder = new ScriptedEmbedder(), at = "index") => {
    const index = await LocalIndex.open({ dir: join(dir, at), collection, embedder, fields });
    t.after(() => index.close());
    return index;
  };
  const indexes = [await local("one"), await local("two"), await local("three")];
  for (const index of indexes)
    await index.put(
      ["shown", "hidden"].map((state) => ({
        id: `${index.collection}-${state}`,
        markdown: "A red lantern.",
        fields: { state },
      })),
    );
  const signer = createSigningKeyPair({ maxTokenLifetimeS: 120 });
  const filtered = createKey({ scope: "read", label: "filtered", baseFilter: shown });
  const server = await startServer({
    indexes,
    keys: [...keys, filtered.entry],
    signingKeys: [signer.entry],
    tokenLifetimeCeilingS: 120,
    blobSource: { uri: blobs },
  });
  t.after(() => server.close());
  cleanupLast(t, dir);
  const token = (collections: string[]) =>
    mintToken({
      privateKey: signer.secret,
      keyId: signer.entry.keyId,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      collections,
      filter: shown,
    });
  const client = (key: string, collection = "one") =>
    new GroveIndexClient({ url: server.url, key, collection });
  const call = (path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${bearer}`, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { local, indexes, token, client, call, filteredKey: filtered.secret };
}

it("finds in several collections, within those a token names", async (t) => {
  const { indexes, token, client, call } = await open(t);
  const query = { words: "red lantern", limit: 10 };
  const all = await client(bearer).findCollections(["one", "two", "three"], query);
  const { hits } = await findAcross(indexes, query);
  assert.equal(hits.length, 6);
  const order = (found: typeof hits) => found.map((h) => [h.id, h.rank, h.score]);
  assert.deepEqual(order(all.hits), order(hits));

  const reader = client(await token(["one", "two"]));
  const some = await reader.findCollections(["one", "two"], query);
  assert.deepEqual(some.hits.map((h) => h.id).sort(), ["one-shown", "two-shown"]);
  await assert.rejects(reader.findCollections(["one", "three"], query), { code: "forbidden" });

  for (const [collections, status] of [
    [["one", "absent"], 404],
    [["one", "one"], 400],
    [[], 400],
    [undefined, 400],
  ] as const)
    assert.equal((await call("/v1/find", { ...query, collections })).status, status);
  const inPath = await call("/v1/collections/one/find", { ...query, collections: ["two"] });
  assert.equal(inPath.status, 400);
  assert.match(await inPath.text(), /\/v1\/find/);
});

it("finds across a local index and a server's, for a key that sees some documents", async (t) => {
  const { local, indexes, client, filteredKey } = await open(t);
  const mine = await local("mine", new ScriptedEmbedder(), "mine");
  await mine.put({ id: "mine", markdown: "A red lantern.", fields: { state: "shown" } });
  const image = (id: string) => {
    const sha256 = sha256Hex(id);
    const views = [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }];
    const fields = { state: "shown" };
    return { documents: [{ id, uri: id, version: "1", fields, content: { sha256, views } }] };
  };
  await mine.sync(image("my-image"));
  await indexes[0]!.sync(image("their-image"));
  const query = { words: "red lantern", mode: "keyword" as const, deadlineMs: 20000 };
  for (const pair of [
    [mine, client(filteredKey)],
    [client(filteredKey), mine],
  ]) {
    const found = await findAcross(pair, query);
    assert.deepEqual(found.hits.map((h) => h.id).sort(), ["mine", "one-shown"]);
    const like = await findAcross(pair, { like: { id: "my-image" }, deadlineMs: 20000 });
    assert.ok(like.hits.some((h) => h.id === "their-image"));
    await assert.rejects(findAcross(pair, { ...query, deadlineMs: 0 }), {
      code: "deadline_exceeded",
    });
  }
  const other = Object.assign(new ScriptedEmbedder(), { id: "other-space" });
  const mismatched = await local("other", other, "other");
  for (const key of [filteredKey, bearer])
    await assert.rejects(findAcross([mismatched, client(key)], query), {
      code: "embedder_changed",
    });
});

it("speaks only to a version of the same contract", async (t) => {
  const root = join(import.meta.dirname, "../..");
  const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  assert.equal(packageVersion, manifest.version);
  assert.ok(
    compatible("1.0.0", "1.0.3") && compatible("0.2.0", "0.2.7") && compatible("1.0.0", "1.1.0"),
  );
  assert.ok(!compatible("1.0.0", "2.0.0"));
  assert.ok(!compatible("1.0.0", "unknown"));

  const { call } = await open(t);
  const served = await call("/v1/capabilities");
  assert.equal(served.headers.get(VERSION_HEADER), packageVersion);
  assert.equal(((await served.json()) as { version: string }).version, packageVersion);
  const refused = await call("/v1/capabilities", undefined, { [VERSION_HEADER]: "99.0.0" });
  assert.equal(refused.status, 409);
  assert.equal(
    ((await refused.json()) as { error: { code: string } }).error.code,
    "version_unsupported",
  );

  const sent: (string | null)[] = [];
  const client = new GroveIndexClient({
    url: "http://stub",
    key: "key",
    fetch: async (_, init) => {
      sent.push(new Headers(init?.headers).get(VERSION_HEADER));
      return Response.json({}, { headers: { [VERSION_HEADER]: "99.0.0" } });
    },
  });
  await assert.rejects(client.warm(), {
    code: "version_unsupported",
    details: { client: packageVersion, server: "99.0.0" },
  });
  assert.deepEqual(sent, [packageVersion]);
});

it("serves an OpenAPI document that is the committed one", async (t) => {
  const { call } = await open(t);
  const document = (await (await call("/v1/openapi.json")).json()) as Record<string, unknown>;
  assert.equal(document.openapi, "3.1.0");
  const snapshot = await readSnapshot();
  assert.deepEqual(breakingChanges(snapshot, document), [], "these changes break callers of /v1");
  assert.deepEqual(document, snapshot, "run `pnpm openapi` and commit docs/openapi.json");
});

it("describes each answer in full", async (t) => {
  const { call } = await open(t);
  const sha256 = sha256Hex(NOTE);
  const listed = { id: "listed", uri: "doc:listed", version: "1", fields: { state: "shown" } };
  const answers: Record<string, unknown> = {};
  const check = async (name: string, schema: z.ZodType, path: string, body?: unknown) => {
    const response = await call(path, body);
    const answer = (await response.json()) as Record<string, unknown>;
    // Parsing drops what the schema does not name.
    assert.deepEqual(schema.parse(answer), answer, name);
    answers[name] = answer;
    return answer;
  };
  const { job } = await check("sync", ANSWERS.sync, "/v1/collections/one/sync", {
    documents: [
      { ...listed, content: { sha256, views: [{ view: "v", kind: "text", sha256, text: NOTE }] } },
    ],
  });
  if (job) await check("job", JOB_ANSWER, `/v1/jobs/${job}`);
  const bodies: Record<keyof typeof ANSWERS, unknown> = {
    sync: { documents: [listed] },
    warm: {},
    describe: {},
    status: { checkDrift: true },
    pending: { documents: [{ ...listed, id: "new" }] },
    "held-views": { views: [sha256] },
    "held-documents": { ids: ["one"] },
    find: { words: "red lantern" },
    "example-vector": { example: { id: "one-shown" } },
    outliers: { ids: ["one-shown", "one-hidden"] },
    get: { id: "one-shown" },
    list: { limit: 1 },
    put: { documents: { id: "note", markdown: NOTE, fields: { state: "shown" } } },
    patch: { ids: "one-shown", fields: { state: "hidden" } },
    remove: { ids: ["one-hidden"] },
  };
  for (const op of OPERATIONS)
    if (op !== "media") await check(op, ANSWERS[op], `/v1/collections/one/${op}`, bodies[op]);
  assert.ok((answers.find as { hits: unknown[] }).hits.length > 0);
  await check("collections", COLLECTIONS_ANSWER, "/v1/collections");
  await check("capabilities", CAPABILITIES_ANSWER, "/v1/capabilities");
  await check("error", ERROR_ANSWER, "/v1/collections/one/find", { limit: "many" });
});

it("names each change that could break a caller, and no other", async () => {
  const was = await readSnapshot();
  type Schema = {
    properties: Record<string, object>;
    required: string[];
  };
  const breaks = (
    change: (schemas: Record<string, Schema>, paths: Record<string, object>) => void,
  ) => {
    const now = structuredClone(was) as {
      components: { schemas: Record<string, Schema> };
      paths: Record<string, object>;
    };
    change(now.components.schemas, now.paths);
    return breakingChanges(was, now).length;
  };
  assert.equal(
    breaks((schemas, paths) => {
      schemas.FindRequest!.properties.added = { type: "string" };
      schemas.FindAnswer!.properties.added = { type: "string" };
      schemas.FindAnswer!.required.push("added");
      paths["/v1/added"] = {};
    }),
    0,
  );
  const breaking: Parameters<typeof breaks>[0][] = [
    (_, paths) => delete paths["/v1/find"],
    (schemas) => delete schemas.FindRequest!.properties.words,
    (schemas) => delete schemas.FindAnswer!.properties.hits,
    (schemas) => schemas.GetRequest!.required.push("where"),
    (schemas) => schemas.FindAnswer!.required.pop(),
    (schemas) => (schemas.FindRequest!.properties.limit = { type: "string" }),
    (schemas) => (schemas.FindAnswer!.properties.fresh = { type: "string" }),
  ];
  for (const change of breaking) assert.ok(breaks(change) > 0, String(change));
});

it("allows new hit media kinds but flags the loss of an existing kind", async () => {
  const was = await readSnapshot();
  const now = structuredClone(was) as {
    components: {
      schemas: {
        FindAnswer: {
          properties: { hits: { items: { properties: { media: { enum: string[] } } } } };
        };
      };
    };
  };
  const { FindAnswer } = now.components.schemas;
  const kinds = FindAnswer.properties.hits.items.properties.media.enum;
  kinds.push("another");
  assert.deepEqual(breakingChanges(was, now), []);
  kinds.splice(kinds.indexOf("transcript"), 1);
  assert.ok(breakingChanges(was, now).some((change) => change.includes("transcript removed")));
});

it("allows new hit signals but flags the loss of an existing signal", async () => {
  const was = await readSnapshot();
  const now = structuredClone(was);
  type Signals = { items: { properties: { signal: { enum: string[] } } } };
  const { FindAnswer } = (
    now.components as {
      schemas: {
        FindAnswer: { properties: { hits: { items: { properties: { signals: Signals } } } } };
      };
    }
  ).schemas;
  const names = FindAnswer.properties.hits.items.properties.signals.items.properties.signal.enum;
  names.push("another");
  assert.deepEqual(breakingChanges(was, now), []);
  names.splice(names.indexOf("words-image"), 1);
  assert.ok(breakingChanges(was, now).some((change) => change.includes("words-image removed")));
});
