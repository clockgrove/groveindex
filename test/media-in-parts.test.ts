import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import type { SyncView } from "../src/contract/sync.ts";
import { createKey, startServer } from "../src/index.ts";
import { PART_KEPT_MS, Parts, queuedDocument, sweepParts } from "../src/parts.ts";
import { GroveIndexError } from "../src/errors.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { sha256Hex } from "../src/source.ts";
import { syncSource } from "../src/sync-source.ts";
import { partPath } from "../src/wire.ts";
import { bearer, keys } from "./helpers/access.ts";
import { picture, pictures } from "./helpers/pictures.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const MiB = 2 ** 20;
const reader = createKey({ scope: "read", label: "reader" });

/** A server on a folder with a 2 MiB limit for one part, and a client that counts its requests. */
async function serve(t: TestContext) {
  t.mock.method(process, "constrainedMemory", () => 128 * MiB);
  const dir = await tempDir("media-in-parts");
  const server = await startServer({
    store: { dir },
    embedder: "scripted",
    keys: [...keys, reader.entry],
  });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  const sent: { method: string; path: string; bytes: number }[] = [];
  let fail: ((path: string) => boolean) | undefined;
  const counting: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body;
    sent.push({
      method: init?.method ?? "GET",
      path,
      bytes: typeof body === "string" ? body.length : ((body as Uint8Array)?.length ?? 0),
    });
    if (fail?.(path)) throw new Error("cut off");
    return fetch(input, init);
  };
  const client = new GroveIndexClient({
    url: server.url,
    key: bearer,
    fetch: counting,
    retries: 0,
  });
  const puts = () => sent.filter((r) => r.method === "PUT").length;
  return {
    dir,
    server,
    client,
    sent,
    puts,
    cut(when?: (path: string) => boolean) {
      fail = when;
    },
  };
}

const found = async (client: GroveIndexClient, words: string) =>
  (await client.find({ words, limit: 1 })).hits.map((h) => h.id);

test("media reaches a server in parts, and an interrupted run goes on without sending them twice", async (t) => {
  const { dir, client, sent, puts, cut } = await serve(t);
  // Five pictures of 600 KiB: more than one request may hold here, so they go in several parts.
  const source = pictures({
    lantern: [0, 1, 2, 3, 4].map((i) => picture(`red lantern ${i}`, 600 * 1024)),
    kettle: [picture("copper kettle")],
  });
  cut((path) => path.endsWith("/sync") && puts() > 0);
  await assert.rejects(syncSource(client, source), { code: "remote_failed" });
  const first = puts();
  assert.ok(first >= 2, `sent ${first} parts`);
  // Nothing of a document shows before the request that names its parts.
  assert.deepEqual((await client.list()).documents, []);
  cut();
  const result = await syncSource(client, source);
  assert.equal(result.written, 2);
  assert.equal(puts(), first, "no part is sent twice");
  // No request holds media, and none is larger than the part limit.
  for (const r of sent) assert.ok(r.bytes <= 2 * MiB, `${r.method} ${r.path} had ${r.bytes}`);
  assert.deepEqual(await found(client, "red lantern 3"), ["lantern"]);
  assert.deepEqual(await found(client, "copper kettle"), ["kettle"]);
  // The parts went with the job.
  const queued = await readdir(join(dir, "queue")).catch(() => []);
  assert.deepEqual(queued, []);
});

test("a document the server refuses does not end the run, and is named with the reason", async (t) => {
  const { client } = await serve(t);
  const source = pictures({
    a: [picture("green door")],
    b: [picture("too large", 3 * MiB)],
    c: [picture("blue boat")],
  });
  const result = await syncSource(client, source);
  assert.equal(result.written, 2);
  assert.equal(result.failed, 1);
  assert.deepEqual(
    result.errors?.map(({ id, error }) => [id, error.code]),
    [["b", "payload_too_large"]],
  );
  assert.deepEqual(result.needed, ["b"]);
  assert.deepEqual(await found(client, "green door"), ["a"]);
  assert.deepEqual(await found(client, "blue boat"), ["c"]);
});

test("a part is only for those who may write its collection, and must be what its name says", async (t) => {
  const { server, client } = await serve(t);
  const bytes = picture("a part");
  const name = sha256Hex(bytes);
  const call = (method: string, part: string, key: string, body?: Uint8Array) =>
    fetch(server.url + partPath("default", part), {
      method,
      headers: { authorization: `Bearer ${key}` },
      ...(body && { body, duplex: "half" }),
    } as RequestInit);
  assert.equal((await call("PUT", name, bearer, picture("other bytes"))).status, 400);
  assert.equal((await call("HEAD", name, bearer)).status, 404);
  assert.equal((await call("PUT", name, bearer, bytes)).status, 200);
  assert.equal((await call("HEAD", name, bearer)).status, 200);
  assert.equal((await call("PUT", "../x", bearer, bytes)).status, 404);
  // A key that may only read learns nothing of a part, held or not.
  assert.equal((await call("HEAD", name, reader.secret)).status, 403);
  assert.equal((await call("HEAD", sha256Hex("none"), reader.secret)).status, 403);
  // A view that ends past its part is refused for its document alone.
  const view: SyncView = {
    view: "f0",
    kind: "image",
    sha256: name,
    part: name,
    at: 1,
    bytes: bytes.length,
  };
  const result = await client.sync({
    documents: [{ id: "a", uri: "a", version: "1", content: { sha256: "c", views: [view] } }],
  });
  assert.deepEqual(
    result.errors?.map(({ id, error }) => [id, error.code]),
    [["a", "invalid_input"]],
  );
});

test("a queued view is measured from its bytes, whatever was said of it", async (t) => {
  const { dir, server } = await serve(t);
  // A PNG header of 3 by 2 pixels.
  const png = new Uint8Array(33);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  png.set([0, 0, 0, 3, 0, 0, 0, 2], 16);
  const name = sha256Hex(png);
  const put = await fetch(server.url + partPath("default", name), {
    method: "PUT",
    headers: { authorization: `Bearer ${bearer}` },
    body: png,
  });
  assert.equal(put.status, 200);
  const { link, mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "queue"), { recursive: true });
  const kept = `${name}.${randomUUID()}`;
  await link(join(dir, "parts", sha256Hex("default"), name), join(dir, "queue", kept));
  const view = { view: "f0", kind: "image" as const, sha256: name, part: kept, at: 0, bytes: 33 };
  const doc = await queuedDocument(dir, {
    id: "a",
    uri: "a",
    version: "1",
    content: { sha256: "c", views: [{ ...view, pixels: 1 }] },
  });
  assert.equal(doc.content?.views[0]?.pixels, 6);
});

test("an index in the same process takes a document larger than one queued document may be", async (t) => {
  t.mock.method(process, "constrainedMemory", () => 128 * MiB);
  const dir = await tempDir("media-in-parts-local");
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(async () => {
    index.close();
    await cleanup(dir);
  });
  const source = pictures({
    lantern: [0, 1, 2, 3, 4].map((i) => picture(`red lantern ${i}`, 600 * 1024)),
  });
  const result = await syncSource(index, source);
  assert.equal(result.written, 1);
  assert.deepEqual(
    (await index.find({ words: "red lantern 4", limit: 1 })).hits.map((h) => h.id),
    ["lantern"],
  );
});

test("a part that nothing names goes after a day, or when its room is needed", async (t) => {
  const dir = await tempDir("parts-kept");
  t.after(() => cleanup(dir));
  let room = async () => {};
  const parts = new Parts(
    dir,
    "c",
    () => room(),
    async () => "home",
  );
  const first = picture("a part");
  const give = (bytes: Uint8Array) =>
    (async function* () {
      yield bytes;
    })();
  // Two senders of one part leave one part.
  const [one, other] = await Promise.all([
    parts.take(give(first), MiB, sha256Hex(first)),
    parts.take(give(first), MiB, sha256Hex(first)),
  ]);
  assert.deepEqual(one, other);
  assert.equal(await parts.held(one.part), first.length);
  await sweepParts(dir, Date.now() + PART_KEPT_MS - 60_000);
  assert.equal(await parts.held(one.part), first.length);
  await sweepParts(dir, Date.now() + PART_KEPT_MS + 60_000);
  assert.equal(await parts.held(one.part), undefined);
  // With the disk full, the older part makes way for the one that comes.
  await parts.take(give(first), MiB);
  room = async () => {
    if ((await parts.held(one.part)) !== undefined)
      throw new GroveIndexError("disk_full", "The disk is full.");
  };
  const next = picture("another part");
  const taken = await parts.take(give(next), MiB);
  assert.equal(await parts.held(one.part), undefined);
  assert.equal(await parts.held(taken.part), next.length);
});
