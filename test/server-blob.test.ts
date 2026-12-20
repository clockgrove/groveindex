import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { openBlobSource } from "../src/blob-source.ts";
import type { FindResult, SyncRequest, SyncResult } from "../src/contract.ts";
import { GroveIndexError } from "../src/errors.ts";
import { LocalIndex } from "../src/local.ts";
import { type GroveIndexServer, startServer } from "../src/server.ts";
import { sha256Hex } from "../src/source.ts";
import { CAPABILITIES_PATH, operationPath } from "../src/wire.ts";
import { stubS3 } from "./helpers/blob-stores.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

const KEY = "blob-test-key";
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
  fields: { kind: "sprite" },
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
      key: KEY,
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
    assert.deepEqual((first.json as SyncResult).needed, ["porch"]);
    return post(server, "sync", { documents: [doc(view, true)] } satisfies {
      documents: unknown[];
    } as SyncRequest);
  }

  const words = async (server: GroveIndexServer) =>
    ((await post(server, "find", { words: CAPTION })).json as FindResult).hits.map((h) => h.id);

  async function s3Source(options: { endpoint?: string; region?: string }) {
    const stub = await stubS3({ [HASH]: BYTES }, REFUSED, dirs);
    const source = await openBlobSource(
      {
        uri: "s3://bucket",
        options,
        credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
        env: CREDS,
      },
      { adapters: [stub.adapter] },
    );
    return { gets: stub.gets, source };
  }

  it("indexes a view sent by hash as if its bytes were sent", async () => {
    const root = await folderRoot({ [HASH]: BYTES });
    const byHash = await local();
    const viaHash = await serve(byHash, { uri: root });
    const done = await syncView(viaHash, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 200);
    assert.equal((done.json as SyncResult).embeddedImages, 1);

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

  it("answers a missing or refused hash as unresolvable, reading only by GET", async () => {
    const { gets, source } = await s3Source({ region: "us-east-1" });
    const embedder = new CountingEmbedder();
    const server = await serve(await local(embedder), source);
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
    assert.deepEqual(gets, [MISSING, REFUSED]);
    for (const h of gets) assert.match(h, /^[0-9a-f]{64}$/);
  });

  it("does not read a view hash the index already holds", async () => {
    const { gets, source } = await s3Source({ region: "us-east-1" });
    const server = await serve(await local(), source);
    const view = { view: "v", sha256: HASH, mediaType: "image/png" };
    assert.equal((await syncView(server, view)).status, 200);
    assert.deepEqual(gets, [HASH]);
    const again = await post(server, "sync", { documents: [doc(view, true)] });
    assert.equal(again.status, 200);
    assert.deepEqual(gets, [HASH]);
  });

  it("reads a view by hash from an https store", async () => {
    const fetchStub = (async (url: string | URL | Request) =>
      String(url) === `https://media.example.test/sha256/${HASH}`
        ? new Response(BYTES)
        : new Response(null, { status: 404 })) as typeof fetch;
    const source = await openBlobSource(
      { uri: "https://media.example.test" },
      { fetch: fetchStub },
    );
    const server = await serve(await local(), source);
    const done = await syncView(server, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 200);
    assert.equal((done.json as SyncResult).embeddedImages, 1);
    assert.deepEqual(await words(server), ["porch"]);
  });

  it("reads a view by hash from an s3 store on an R2 endpoint", async () => {
    const { gets, source } = await s3Source({ endpoint: "https://acct.r2.cloudflarestorage.com" });
    const server = await serve(await local(), source);
    const done = await syncView(server, { view: "v", sha256: HASH, mediaType: "image/png" });
    assert.equal(done.status, 200);
    assert.equal((done.json as SyncResult).embeddedImages, 1);
    assert.deepEqual(await words(server), ["porch"]);
    assert.deepEqual(gets, [HASH]);
  });

  it("answers its capabilities to a caller holding the key", async () => {
    const root = await folderRoot({});
    const withSource = await serve(await local(), { uri: root });
    const without = await serve(await local());
    const ask = (s: GroveIndexServer, key?: string) =>
      fetch(`${s.url}${CAPABILITIES_PATH}`, {
        ...(key !== undefined && { headers: { authorization: `Bearer ${key}` } }),
      });
    assert.deepEqual(await (await ask(withSource, KEY)).json(), { resolvesHashes: true });
    assert.deepEqual(await (await ask(without, KEY)).json(), { resolvesHashes: false });
    assert.equal((await ask(withSource)).status, 401);
  });

  it("fails to start on bad blob settings", async () => {
    await assert.rejects(
      startServer({
        indexes: [await local()],
        key: KEY,
        blobSource: { uri: "s3://bucket", env: {} },
      }),
      (e: unknown) => e instanceof GroveIndexError && e.code === "store_settings_invalid",
    );
  });
});
