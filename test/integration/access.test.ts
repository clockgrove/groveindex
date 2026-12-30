import { findAcross } from "../../src/find-across.ts";
import { openClient } from "../helpers/client.ts";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createKey, createSigningKeyPair, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "../helpers/source.ts";

async function fixture(t: TestContext) {
  const dir = await tempDir("access");
  const index = await LocalIndex.open({
    dir,
    collection: "one",
    fields: FIELDS,
    embedder: new CountingEmbedder(),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return { dir, index };
}

test("generated configuration authorizes by route and collection before parsing", async (t) => {
  const { dir, index } = await fixture(t);
  const write = createKey({ scope: "write", label: "write" });
  const read = createKey({ scope: "read", label: "read", collections: ["one"] });
  const filtered = createKey({
    scope: "write",
    label: "filtered",
    baseFilter: [{ field: "kind", op: "=", value: "image" }],
  });
  const signing = createSigningKeyPair({ maxTokenLifetimeS: 120 });
  const config = join(dir, "config.json");
  const json = JSON.stringify({
    keys: [write.entry, read.entry, filtered.entry],
    signingKeys: [signing.entry],
    tokenLifetimeCeilingS: 120,
  });
  assert.ok(!json.includes(signing.secret));
  for (const { secret, entry } of [write, read, filtered]) {
    const parts = secret.split("_");
    assert.ok(
      parts.length === 4 &&
        parts[0] === "gidx" &&
        parts[1] === "default" &&
        parts[2] === entry.keyId,
    );
    assert.ok(!json.includes(parts[3]!));
    assert.ok(sha256Hex(parts[3]!) === entry.secretHash);
  }
  await writeFile(config, json);
  const server = await startServer({
    ...JSON.parse(await readFile(config, "utf8")),
    indexes: [index],
  });
  t.after(() => server.close());
  async function request(key: string, path: string, body?: string) {
    const response = await fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${key}` },
      body,
    });
    if (response.status === 403)
      assert.equal(
        ((await response.json()) as { error: { code: string } }).error.code,
        "forbidden",
      );
    else await response.arrayBuffer();
    return response.status;
  }
  for (const op of [
    "find",
    "outliers",
    "get",
    "list",
    "media",
    "held-documents",
    "describe",
    "status",
    "warm",
    "example-vector",
    "sync",
    "put",
    "remove",
    "pending",
    "held-views",
    "jobs",
    "jobs/status",
  ]) {
    const path = "/v1/collections/one/" + op;
    const row = ["find", "outliers", "get", "list", "media", "held-documents"].includes(op);
    const metadata = ["describe", "status", "warm", "example-vector"].includes(op);
    const valid = op.startsWith("jobs") ? 404 : 400;
    assert.equal(await request(filtered.secret, path, "{"), row ? 400 : 403, op);
    assert.equal(await request(read.secret, path, "{"), row || metadata ? valid : 403, op);
    assert.equal(await request(write.secret, path, "{"), valid, op);
    assert.equal(await request(read.secret, path.replace("/one/", "/two/"), "{"), 403, op);
  }
  assert.equal(await request(read.secret, "/v1/collections/one/warm", "{}"), 200);
  for (const path of ["/v1/collections", "/v1/capabilities"]) {
    assert.equal(await request(read.secret, path), 200);
    assert.equal(await request(write.secret, path), 200);
    assert.equal(await request(filtered.secret, path), 403);
  }
  for (const path of ["/mcp", "/v1/jobs/status"]) {
    assert.equal(await request(read.secret, path), 403);
    assert.equal(await request(filtered.secret, path), 403);
  }
});

test("10,000 bad credentials give the same refusal without opening or writing anything", async (t) => {
  const { index, dir } = await fixture(t);
  const key = createKey({ scope: "write", label: "test" });
  const calls: string[] = [];
  const observed = new Proxy(index, {
    get(target, name) {
      calls.push(String(name));
      return Reflect.get(target, name);
    },
  });
  const server = await startServer({ indexes: [observed], keys: [key.entry] });
  t.after(() => server.close());
  calls.length = 0;
  const files = await readdir(dir, { recursive: true });
  const bad = [
    key.secret.replace("_default_", "_other_"),
    key.secret.replace(key.entry.keyId, "unknown"),
    key.secret + "x",
  ];
  let refusal: string | undefined;
  for (let i = 0; i < 10000; i++) {
    const response = await fetch(server.url + "/v1/collections/one/remove", {
      method: "POST",
      headers: { authorization: `Bearer ${bad[i % 3]}` },
      body: '{"ids":["one"]}',
    });
    assert.equal(response.status, 401);
    const body = await response.text();
    refusal ??= body;
    assert.equal(body, refusal);
  }
  assert.equal(JSON.parse(refusal!).error.code, "unauthorized");
  assert.deepEqual(calls, []);
  assert.deepEqual(await readdir(dir, { recursive: true }), files);
});

async function filteredMedia(t: TestContext) {
  const { dir, index } = await fixture(t);
  const key = createKey({
    scope: "read",
    label: "filtered",
    baseFilter: [{ field: "kind", op: "!=", value: "private" }],
  });
  const missing = createKey({
    scope: "read",
    label: "missing",
    baseFilter: [{ field: "absent", op: "=", value: "x" }],
  });
  const changed = createKey({
    scope: "read",
    label: "changed",
    baseFilter: [{ field: "kind", op: "=", value: "x" }],
    fieldTypes: { kind: "version" },
  });
  const root = join(dir, "bytes");
  await mkdir(join(root, "sha256"), { recursive: true });
  const server = await startServer({
    indexes: [index],
    keys: [key.entry, missing.entry, changed.entry],
    blobSource: { uri: root },
  });
  t.after(() => server.close());
  async function request(op: string, body: unknown, secret = key.secret) {
    const r = await fetch(server.url + "/v1/collections/one/" + op, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return { status: r.status, text: await r.text() };
  }
  function doc(id: string, kind?: string) {
    const sha256 = sha256Hex(id);
    return {
      id,
      uri: "doc://" + id,
      version: "1",
      fields: { ...(kind && { kind }) },
      content: {
        sha256,
        views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
      },
    };
  }
  for (const id of ["visible", "hidden"]) await writeFile(join(root, "sha256", sha256Hex(id)), id);
  const visible = doc("visible", "public");
  await index.sync({ documents: [visible] });
  return { request, visible, index, root, doc, missing, changed };
}

test("server rejects where fields found only on hidden sidecars", async (t) => {
  const { request, index, doc, visible } = await filteredMedia(t);
  const before = await request("list", { where: "tempo=100" });
  assert.equal(before.status, 400);
  assert.equal(JSON.parse(before.text).error.code, "invalid_input");
  await index.sync({
    documents: [visible, { ...doc("hidden", "private"), sidecar: { tempo: 100 } }],
  });
  assert.deepEqual(await request("list", { where: "tempo=100" }), before);
});

test("media request filters narrow visibility before reading bytes", async (t) => {
  const { request } = await filteredMedia(t);
  const sha256 = sha256Hex("visible");
  const excluded = await request("media", {
    sha256,
    filter: [{ field: "kind", op: "=", value: "private" }],
  });
  assert.deepEqual(excluded, await request("media", { sha256: sha256Hex("unknown") }));
  const invalid = await request("media", {
    sha256,
    filter: [{ field: "undeclared", op: "=", value: "public" }],
  });
  assert.equal(invalid.status, 400);
  assert.equal(JSON.parse(invalid.text).error.code, "invalid_input");
});

test("visible media reports blob source hash mismatch", async (t) => {
  const { request, root } = await filteredMedia(t);
  const sha256 = sha256Hex("visible");
  await writeFile(join(root, "sha256", sha256), "wrong");
  const response = await request("media", { sha256 });
  assert.equal(response.status, 500);
  const { error } = JSON.parse(response.text);
  assert.equal(error.code, "hash_mismatch");
  assert.equal(error.details.actual, sha256Hex("wrong"));
});

test("ANDed filters hide ids, URIs and hashes exactly as before insertion", async (t) => {
  const { request, index, doc, visible, missing, changed } = await filteredMedia(t);
  const sha256 = sha256Hex("hidden");
  async function probes() {
    return Promise.all([
      request("outliers", { ids: ["visible", "hidden"] }),
      request("get", { id: "hidden" }),
      request("media", { sha256 }),
      ...[{ id: "hidden" }, { uri: "doc://hidden" }, { sha256 }].map((like) =>
        request("find", { like }),
      ),
    ]);
  }
  const absent = await probes();
  await index.sync({ documents: [visible, doc("hidden", "private"), doc("unset")] });
  assert.deepEqual(await probes(), absent);
  assert.deepEqual(await request("media", { sha256: sha256Hex("visible") }), {
    status: 200,
    text: "visible",
  });
  assert.equal(JSON.parse((await request("get", { id: "visible" })).text).id, "visible");
  assert.deepEqual(
    JSON.parse((await request("list", {})).text).documents.map((d: { id: string }) => d.id),
    ["visible"],
  );
  assert.deepEqual(
    JSON.parse((await request("list", { where: "kind=private" })).text).documents,
    [],
  );
  assert.deepEqual(
    JSON.parse(
      (
        await request("find", {
          words: "visible",
          filter: [{ field: "kind", op: "=", value: "private" }],
        })
      ).text,
    ).hits,
    [],
  );
  for (const r of [
    await request("list", { where: "absent=x" }),
    await request("list", {}, missing.secret),
    await request("list", {}, changed.secret),
  ]) {
    assert.equal(r.status, 400);
    assert.equal(JSON.parse(r.text).error.code, "invalid_input");
  }
});

test("a filtered remote search checks the declaration in every collection", async (t) => {
  const dir = await tempDir("filtered-across");
  const indexes: LocalIndex[] = [];
  const key = createKey({
    scope: "read",
    label: "across",
    baseFilter: [{ field: "kind", op: "=", value: "visible" }],
  });
  const keyVariable = "GIDX_TEST_FILTERED_ACROSS";
  process.env[keyVariable] = key.secret;
  t.after(async () => {
    delete process.env[keyVariable];
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  for (const collection of ["a", "b", "c"]) {
    const index = await LocalIndex.open({
      dir,
      collection,
      fields: collection === "c" ? {} : FIELDS,
      embedder: new CountingEmbedder(),
    });
    indexes.push(index);
    await index.sync({
      documents: ["visible", "hidden"].map((kind) => {
        const id = collection + kind;
        const sha256 = sha256Hex(id);
        return {
          id,
          uri: "urn:" + id,
          version: "1",
          ...(collection !== "c" && { fields: { kind } }),
          content: {
            sha256,
            views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
          },
        };
      }),
    });
  }
  const server = await startServer({ indexes, keys: [key.entry] });
  try {
    const remote = (collection: string) => openClient({ url: server.url, keyVariable, collection });
    const [a, b, c] = await Promise.all([remote("a"), remote("b"), remote("c")]);
    const shown = { id: "avisible", uri: "urn:avisible", fields: { kind: "visible" } };
    assert.deepEqual(await a.get({ id: "avisible" }), shown);
    assert.equal(await a.get({ id: "ahidden" }), null);
    assert.deepEqual(await a.list({ limit: 1 }), { documents: [shown] });
    const result = await findAcross([a, b], { words: "visible" });
    assert.deepEqual(result.hits.map((h) => h.id).sort(), ["avisible", "bvisible"]);
    await assert.rejects(findAcross([a, c], { words: "visible" }), { code: "invalid_input" });
  } finally {
    await server.close();
  }
});

test("a rebuild that starts other collections over needs a key for all of them", async (t) => {
  const { dir, index } = await fixture(t);
  const first = new CountingEmbedder();
  const two = await LocalIndex.open({ dir, collection: "two", fields: FIELDS, embedder: first });
  await index.put({ id: "a", markdown: "alpha" });
  await two.put({ id: "b", markdown: "beta" });
  await index.close();
  await two.close();
  const limited = createKey({ scope: "write", label: "limited", collections: ["one"] });
  const both = createKey({ scope: "write", label: "both", collections: ["one", "two"] });
  const rebuild = async (embedder: CountingEmbedder, ...secrets: string[]) => {
    const server = await startServer({
      store: { dir },
      collection: "one",
      fields: FIELDS,
      embedder,
      keys: [limited.entry, both.entry],
      log: () => {},
      listen: false,
    });
    const codes: (string | undefined)[] = [];
    for (const secret of secrets) {
      const request = new Request(`${server.url}/v1/collections/one/sync`, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        body: JSON.stringify({ documents: [], rebuild: true }),
      });
      const { error } = (await (await server.fetch(request)).json()) as {
        error?: { code: string };
      };
      codes.push(error?.code);
    }
    await server.close();
    return codes;
  };
  // Other embedders keep their documents apart, so the rebuild for them leaves "two" as it is.
  const second = Object.defineProperty(new CountingEmbedder(), "revision", { value: "next" });
  assert.deepEqual(await rebuild(second, limited.secret), [undefined]);
  // Back with the first ones, it takes the table that "two" is in.
  assert.deepEqual(await rebuild(first, limited.secret, both.secret, limited.secret), [
    "forbidden",
    undefined,
    undefined,
  ]);
});
