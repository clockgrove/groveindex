import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { type StoreAdapter, StoreError } from "@clockgrove/grovestore";
import type { FindResult } from "../src/contract/find.ts";
import type { IngestJobStatus } from "../src/contract/jobs.ts";
import type { SyncQueued, SyncRequest, SyncResult, SyncWritten } from "../src/contract/sync.ts";
import { settled } from "../src/portable.ts";
import { GroveIndexError } from "../src/errors.ts";
import { LocalIndex } from "../src/local.ts";
import { type GroveIndexServer, startServer } from "../src/server.ts";
import { packageVersion } from "../src/version.ts";
import { sha256Hex } from "../src/source.ts";
import { CAPABILITIES_PATH, jobPath, operationPath } from "../src/wire.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

const KEY = bearer;
const CAPTION = "red lantern glowing on a wooden porch";
const BYTES = Buffer.from(CAPTION);
const HASH = sha256Hex(BYTES);
const MISSING = sha256Hex("absent");
const REFUSED = sha256Hex("refused");
const CREDS = { ID: "AKID", SECRET: "shh" };

const doc = (view: Record<string, unknown>, withContent: boolean) => ({
  id: "porch",
  uri: "doc://porch",
  version: "1:1",
  fields: { kind: "photo" },
  ...(withContent && { content: { sha256: "porch-content", views: [view] } }),
});

describe("a GroveIndex server with a blob source", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: GroveIndexServer[] = [];

  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) l.close();
    await cleanup(...dirs);
  });

  async function local(embedder = new CountingEmbedder()) {
    const dir = await tempDir("blob-store");
    dirs.push(dir);
    const index = await LocalIndex.open({ dir, collection: "c", embedder, fields: FIELDS });
    locals.push(index);
    return index;
  }

  async function folderRoot(files: Record<string, Uint8Array>) {
    const root = await tempDir("blob-root");
    dirs.push(root);
    await mkdir(join(root, "sha256"));
    for (const [name, bytes] of Object.entries(files))
      await writeFile(join(root, "sha256", name), bytes);
    return root;
  }

  async function serve(
    index: LocalIndex,
    blobSource?: Parameters<typeof startServer>[0]["blobSource"],
  ) {
    const server = await startServer({
      indexes: [index],
      keys,
      host: "127.0.0.1",
      ...(blobSource !== undefined && { blobSource }),
    });
    servers.push(server);
    return server;
  }

  async function post(server: GroveIndexServer, op: "sync" | "find" | "status", body: unknown) {
    const response = await fetch(`${server.url}${operationPath("c", op)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: (await response.json()) as never };
  }

  /** Syncs like a caller: first without content, then with it for the ids asked for. */
  async function syncView(server: GroveIndexServer, view: Record<string, unknown>) {
    const first = await post(server, "sync", { documents: [doc(view, false)] });
    assert.equal(first.status, 200);
    assert.deepEqual((first.json as SyncWritten).needed, ["porch"]);
    const sent = await post(server, "sync", { documents: [doc(view, true)] } satisfies {
      documents: unknown[];
    } as SyncRequest);
    if (!("job" in (sent.json as SyncResult))) return { ...sent, done: undefined };
    const { job } = sent.json as SyncQueued;
    const done = await settled(async () => {
      const response = await fetch(server.url + jobPath("c", job), {
        headers: { authorization: `Bearer ${KEY}` },
      });
      return (await response.json()) as IngestJobStatus;
    });
    assert.equal(done.outcome, "committed");
    return { ...sent, done };
  }

  const words = async (server: GroveIndexServer) =>
    ((await post(server, "find", { words: CAPTION })).json as FindResult).hits.map((h) => h.id);

  /** A stub s3 adapter recording every backend call; HASH is present, REFUSED forbidden. */
  function s3Stub(options?: { endpoint?: string; region?: string }) {
    const seen: { call: string; hash: string }[] = [];
    const adapter: StoreAdapter = {
      scheme: "s3",
      open: () => ({
        describe: async () => {
          seen.push({ call: "describe", hash: "" });
          return { identity: "stub", auth: "key" as const };
        },
        get: async (hash: string) => {
          seen.push({ call: "get", hash });
          if (hash === HASH) return new Uint8Array(BYTES);
          if (hash === REFUSED) throw new StoreError("forbidden", "refused");
          throw new StoreError("not_found", "absent");
        },
        has: async (hash: string) => {
          seen.push({ call: "has", hash });
          return hash === HASH;
        },
      }),
    };
    return {
      seen,
      settings: {
        uri: "s3://bucket",
        options: options ?? { region: "us-east-1" },
        credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
        env: CREDS,
        adapters: [adapter],
      },
    };
  }

  it("gives media by hash within the limits of every other filter", async () => {
    const index = await local();
    const server = await serve(index, { uri: await folderRoot({ [HASH]: BYTES }) });
    const image = BYTES.toString("base64");
    const content = { sha256: HASH, views: [{ view: "", sha256: HASH, image }] };
    const document = { id: "porch", uri: "doc://porch", version: "1", content };
    await index.sync({ documents: [document] });
    const media = async (...filter: object[]) => {
      const response = await fetch(`${server.url}${operationPath("c", "media")}`, {
        method: "POST",
        headers: { authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ sha256: HASH, filter }),
      });
      await response.arrayBuffer();
      return response.status;
    };
    assert.equal(await media({ field: "uri", op: "=", value: "doc://porch" }), 200);
    assert.equal(await media({ field: "uri", op: "=", value: "doc://other" }), 404);
    assert.equal(await media({ field: "uri", op: ">", value: "doc://a" }), 400);
    const many = Array.from({ length: 10_001 }, (_, i) => `${i}`);
    assert.equal(await media({ field: "id", op: "in", value: many }), 400);
  });

  it("indexes a view sent by hash as if its bytes were sent", async () => {
    const root = await folderRoot({ [HASH]: BYTES });
    const byHash = await local();
    const viaHash = await serve(byHash, { uri: root });
    const done = await syncView(viaHash, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 202);
    assert.equal(done.done?.embeddedImages, 1);

    const embedder = new CountingEmbedder();
    const direct = await serve(await local(embedder));
    await syncView(direct, { view: "v", sha256: HASH, image: BYTES.toString("base64") });

    assert.deepEqual(await words(viaHash), ["porch"]);
    assert.deepEqual(await words(viaHash), await words(direct));
    assert.equal(embedder.images, 1);
  });

  it("refuses bytes that differ from the hash and indexes nothing", async () => {
    const root = await folderRoot({ [HASH]: Buffer.from("something else") });
    const embedder = new CountingEmbedder();
    const server = await serve(await local(embedder), { uri: root });
    const done = await syncView(server, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 500);
    const error = (done.json as { error: GroveIndexError }).error;
    assert.equal(error.code, "hash_mismatch");
    assert.equal(error.details.sha256, HASH);
    assert.equal(error.details.actual, sha256Hex("something else"));
    assert.equal(((await post(server, "status", {})).json as { documents: number }).documents, 0);
    assert.deepEqual(await words(server), []);
    assert.equal(embedder.images, 0);
  });

  it("answers a missing or refused hash as unresolvable, reading only by get", async () => {
    const { seen, settings } = await s3Stub();
    const embedder = new CountingEmbedder();
    const server = await serve(await local(embedder), settings);
    for (const [sha256, reason] of [
      [MISSING, "missing"],
      [REFUSED, "refused"],
    ] as const) {
      const done = await syncView(server, { view: "v", sha256, mediaType: "image/png" });
      assert.equal(done.status, 422);
      const error = (done.json as { error: GroveIndexError }).error;
      assert.equal(error.code, "hash_unresolvable");
      assert.equal(error.details.reason, reason);
      assert.equal(error.details.sha256, sha256);
    }
    assert.equal(((await post(server, "status", {})).json as { documents: number }).documents, 0);
    assert.equal(embedder.images, 0);
    assert.ok(seen.length >= 2);
    for (const r of seen) assert.equal(r.call, "get");
  });

  it("does not read a view hash the index already holds", async () => {
    const { seen, settings } = await s3Stub();
    const server = await serve(await local(), settings);
    const view = { view: "v", sha256: HASH, mediaType: "image/png" };
    assert.equal((await syncView(server, view)).status, 202);
    const reads = seen.length;
    assert.equal(reads, 1);
    const again = await post(server, "sync", { documents: [doc(view, true)] });
    assert.equal(again.status, 200);
    assert.equal(seen.length, reads);
  });

  it("indexes a view by hash from an https source", async () => {
    const urls: string[] = [];
    const stubFetch = (async (input: unknown) => {
      urls.push(String(input));
      return String(input).endsWith(HASH)
        ? new Response(BYTES)
        : new Response(null, { status: 404 });
    }) as typeof fetch;
    const server = await serve(await local(), {
      uri: "https://blobs.example/base",
      fetch: stubFetch,
    });
    const done = await syncView(server, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 202);
    assert.deepEqual(await words(server), ["porch"]);
    assert.ok(urls.includes(`https://blobs.example/base/sha256/${HASH}`));
  });

  it("indexes a view by hash from an s3 source at an R2 endpoint", async () => {
    const { seen, settings } = s3Stub({
      endpoint: "https://acct.r2.cloudflarestorage.com",
      region: "auto",
    });
    const server = await serve(await local(), settings);
    const done = await syncView(server, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 202);
    assert.deepEqual(await words(server), ["porch"]);
    assert.ok(seen.some((r) => r.call === "get" && r.hash === HASH));
  });

  it("answers its capabilities to a caller holding the key", async () => {
    const root = await folderRoot({});
    const withSource = await serve(await local(), { uri: root });
    const without = await serve(await local());
    const ask = (s: GroveIndexServer, key?: string) =>
      fetch(`${s.url}${CAPABILITIES_PATH}`, {
        ...(key !== undefined && { headers: { authorization: `Bearer ${key}` } }),
      });
    assert.deepEqual(await (await ask(withSource, KEY)).json(), {
      version: packageVersion,
      resolvesHashes: true,
    });
    assert.deepEqual(await (await ask(without, KEY)).json(), {
      version: packageVersion,
      resolvesHashes: false,
    });
    assert.equal((await ask(withSource)).status, 401);
  });

  it("fails to start on bad blob settings", async () => {
    for (const [blobSource, code] of [
      [{ uri: "s3://bucket", env: {} }, "credential_missing"],
      [{ uri: "az://c" }, "store_settings_invalid"],
      [{ uri: "gs://b" }, "store_settings_invalid"],
    ] as const) {
      await assert.rejects(startServer({ indexes: [await local()], keys, blobSource }), { code });
    }
  });
});
