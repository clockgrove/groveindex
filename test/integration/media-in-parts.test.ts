import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { type IncomingMessage, request } from "node:http";
import { open, readdir, readFile, stat, utimes } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { McpFileClient } from "../../src/mcp-session.ts";
import { LanceStore } from "../../src/lance-store.ts";
import type { SyncView } from "../../src/contract/sync.ts";
import { createKey, startServer } from "../../src/index.ts";
import { PART_KEPT_MS, Parts, queuedDocument, sweepParts, withRoom } from "../../src/parts.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { partPath } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { picture, pictures } from "../helpers/pictures.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until, within } from "../helpers/until.ts";

const MiB = 2 ** 20;
const reader = createKey({ scope: "read", label: "reader" });

/** A server on a folder with a 2 MiB limit for one part, and a client that counts its requests. */
async function serve(
  t: TestContext,
  Client: new (
    options: ConstructorParameters<typeof GroveIndexClient>[0],
  ) => GroveIndexClient = GroveIndexClient,
) {
  t.mock.method(process, "constrainedMemory", () => 128 * MiB);
  const dir = await tempDir("media-in-parts");
  const server = await startServer({
    store: { dir },
    mcpSync: Client === McpFileClient,
    embedder: "scripted",
    keys: [...keys, reader.entry],
  });
  t.after(() => server.close());
  cleanupLast(t, dir);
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
  const client = new Client({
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

test("MCP sync queues media and releases uploaded parts before returning", async (t) => {
  const { client, puts, dir, sent } = await serve(t, McpFileClient);
  const release = Promise.withResolvers<void>();
  const embed = ScriptedEmbedder.prototype.embedImages;
  t.mock.method(
    ScriptedEmbedder.prototype,
    "embedImages",
    async function (this: ScriptedEmbedder, images: Uint8Array[]) {
      await release.promise;
      return embed.call(this, images);
    },
  );
  const indexing = syncSource(client, pictures({ lantern: [picture("red lantern")] }));
  try {
    // A poll before embedding finishes proves sync already released the connection.
    await until(async () => sent.some((r) => r.path.includes("/jobs/")), 10000);
    await within(client.status(), "status during sync", 10000);
    assert.deepEqual(await within(found(client, "red lantern"), "find during sync", 10000), []);
  } finally {
    release.resolve();
  }
  const result = await indexing;
  assert.deepEqual(await readdir(join(dir, "parts", sha256Hex("default"))), []);
  assert.equal(puts(), 1);
  assert.ok("written" in result);
  assert.equal(result.written, 1, JSON.stringify(result));
  assert.deepEqual(await found(client, "red lantern"), ["lantern"]);
});

for (const [code, status] of [
  ["credential_missing", 401],
  ["remote_failed", 503],
  ["rate_limited", 429],
] as const) {
  test(`MCP sync reports ${code} and retries immediately on the next index`, async (t) => {
    const { client } = await serve(t, McpFileClient);
    const source = pictures({ lantern: [picture("red lantern")] });
    const failure = t.mock.method(ScriptedEmbedder.prototype, "embedImages", async () => {
      throw new GroveIndexError(code, "Embedding refused.", { details: { status } });
    });
    await assert.rejects(within(syncSource(client, source), "blocked sync", 10000), { code });
    failure.mock.restore();
    const result = await within(syncSource(client, source), "retry", 10000);
    assert.equal(result.written, 1);
    assert.deepEqual(await found(client, "red lantern"), ["lantern"]);
    assert.equal(source.reads, 1);
  });
}

test("a second MCP session waits for an existing folder job before returning", async (t) => {
  const { client, server } = await serve(t, McpFileClient);
  const second = new McpFileClient({ url: server.url, key: bearer });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const embed = ScriptedEmbedder.prototype.embedImages;
  t.mock.method(
    ScriptedEmbedder.prototype,
    "embedImages",
    async function (this: ScriptedEmbedder, images: Uint8Array[]) {
      started.resolve();
      await release.promise;
      return embed.call(this, images);
    },
  );
  const source = pictures({ lantern: [picture("red lantern")] });
  const first = syncSource(client, source);
  const poll = t.mock.method(second, "job");
  try {
    await within(started.promise, "first embedding", 10000);
    const next = syncSource(second, source);
    try {
      await within(
        Promise.race([
          until(async () => poll.mock.callCount() > 0, 10000),
          next.then(() => assert.fail("second index returned during embedding")),
        ]),
        "second session polling",
        10000,
      );
    } finally {
      release.resolve();
    }
    const result = await next;
    assert.equal(result.written, 1);
    assert.deepEqual(await found(second, "red lantern"), ["lantern"]);
    assert.equal(source.reads, 1);
  } finally {
    release.resolve();
    await first;
  }
});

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
  // So is one that has bytes or text of its own as well, and one that names a place and no part.
  const whole = { ...view, at: 0 };
  const lies: Record<string, SyncView> = {
    a: view,
    c: { ...whole, kind: "text", text: "words" },
    d: { view: "f0", kind: "image", sha256: name, at: 0, bytes: bytes.length },
  };
  const result = await client.sync({
    documents: [
      ...Object.entries(lies).map(([id, v]) => ({
        id,
        uri: id,
        version: "1",
        content: { sha256: "c", views: [v] },
      })),
      { id: "e", uri: "e", version: "1", content: { sha256: "c", views: [whole] } },
    ],
  });
  assert.deepEqual(
    result.errors?.map(({ id, error }) => [id, error.code]),
    Object.keys(lies).map((id) => [id, "invalid_input"]),
  );
  assert.ok("job" in result);
  const both = { ...whole, image: Buffer.from(bytes).toString("base64") };
  const sent = await fetch(`${server.url}/v1/collections/default/sync`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
    body: JSON.stringify({
      documents: [{ id: "b", uri: "b", version: "1", content: { sha256: "c", views: [both] } }],
    }),
  });
  assert.equal(sent.status, 400);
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
  const kept = `${name}.${sha256Hex("default").slice(0, 16)}.${randomUUID()}`;
  await link(join(dir, "parts", sha256Hex("default"), name), join(dir, "queue", kept));
  const view = { view: "f0", kind: "image" as const, sha256: name, part: kept, at: 0, bytes: 33 };
  const doc = await queuedDocument(dir, {
    id: "a",
    uri: "a",
    version: "1",
    content: { sha256: "c", views: [{ ...view, pixels: 1 }] },
  });
  assert.equal(doc.content?.views[0]?.pixels, 6);
  // Sound whose length its bytes do not say is not taken on the sender's word.
  const sound = await queuedDocument(dir, {
    id: "b",
    uri: "b",
    version: "1",
    content: {
      sha256: "c",
      views: [{ ...view, kind: "audio", seconds: 1, anchor: { startS: 0, endS: 1 } }],
    },
  });
  await assert.rejects(sound.content!.views[0]!.read!(), { code: "decode_failed" });
});

test("an index in the same process takes a document larger than one queued document may be", async (t) => {
  t.mock.method(process, "constrainedMemory", () => 128 * MiB);
  const dir = await tempDir("media-in-parts-local");
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(async () => {
    await index.close();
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
  const parts = new Parts(
    dir,
    "c",
    async () => {},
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
  // So do many, while the part is being read: Windows then refuses to replace it.
  const reading = await open(join(dir, "parts", sha256Hex("c"), one.part), "r");
  try {
    const many = Array.from({ length: 20 }, () => parts.take(give(first), MiB));
    for (const each of await Promise.all(many)) assert.deepEqual(each, one);
  } finally {
    await reading.close();
  }
  assert.equal(await parts.held(one.part), first.length);
  await sweepParts(dir, Date.now() + PART_KEPT_MS - 60_000);
  assert.equal(await parts.held(one.part), first.length);
  await sweepParts(dir, Date.now() + PART_KEPT_MS + 60_000);
  assert.equal(await parts.held(one.part), undefined);
  // With the disk full, the older part makes way for the one that comes.
  await parts.take(give(first), MiB);
  await withRoom(dir, async () => {
    if ((await parts.held(one.part)) !== undefined)
      throw new GroveIndexError("disk_full", "The disk is full.");
  });
  assert.equal(await parts.held(one.part), undefined);
});

/** Every file of a folder that holds `word`. */
async function holding(dir: string, word: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if ((await readFile(path).catch(() => Buffer.alloc(0))).includes(word)) found.push(path);
  }
  return found;
}

test("a document's media leaves the disk with it, and a part that no job named with the upkeep", async (t) => {
  const { dir, server, client } = await serve(t);
  await syncSource(
    client,
    pictures({ a: [picture("xylophone", 3000)], b: [picture("blue boat", 3000)] }),
  );
  // Once the job has a part, it is kept in one place only.
  assert.deepEqual(await readdir(join(dir, "parts", sha256Hex("default"))), []);
  // A part of two days ago that no job came to name.
  const stray = picture("zeppelin", 3000);
  const put = await fetch(server.url + partPath("default", sha256Hex(stray)), {
    method: "PUT",
    headers: { authorization: `Bearer ${bearer}` },
    body: stray,
  });
  assert.equal(put.status, 200);
  const old = new Date(Date.now() - 2 * PART_KEPT_MS);
  await utimes(join(dir, "parts", sha256Hex("default"), sha256Hex(stray)), old, old);
  await client.remove({ all: true });
  await server.close();
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(() => index.close());
  await until(async () => {
    await index.finishRemoval({ now: true });
    return (await index.status()).removal?.complete === true;
  });
  assert.deepEqual(await holding(dir, "xylophone"), []);
  assert.deepEqual(await holding(dir, "zeppelin"), []);
});

/** A disk of `size` bytes for parts and queue files. */
function disk(t: TestContext, size: number) {
  t.mock.method(LanceStore.prototype, "roomNow", async function (this: LanceStore, bytes: number) {
    let used = 0;
    const seen = new Set<number>();
    for (const folder of ["parts", "queue"])
      for (const entry of await readdir(join(this.dir, folder), {
        recursive: true,
        withFileTypes: true,
      }).catch(() => [])) {
        if (!entry.isFile()) continue;
        const file = await stat(join(entry.parentPath, entry.name)).catch(() => undefined);
        if (!file || seen.has(file.ino)) continue;
        seen.add(file.ino);
        used += file.size;
      }
    if (size - used < bytes) throw new GroveIndexError("disk_full", "The disk is full.");
  });
}

test("parts that nothing names make way for a save, and a document over the disk's room fails alone", async (t) => {
  const { server, client } = await serve(t);
  disk(t, 40 * MiB);
  for (let i = 0; i < 40; i++) {
    const bytes = picture(`stray ${i}`, MiB);
    const sent = await fetch(server.url + partPath("default", sha256Hex(bytes)), {
      method: "PUT",
      headers: { authorization: `Bearer ${bearer}` },
      body: bytes,
    });
    if (!sent.ok) break;
  }
  await client.put({ id: "small", markdown: "x ".repeat(MiB) });
  const result = await syncSource(
    client,
    pictures({
      a: [picture("green door")],
      large: Array.from({ length: 30 }, (_, i) => picture(`film ${i}`, 2 * MiB - 1024)),
      c: [picture("blue boat")],
    }),
  );
  assert.deepEqual(
    result.errors?.map(({ id, error }) => [id, error.code]),
    [["large", "disk_full"]],
  );
  assert.equal(result.written, 2);
});

test("a part that is arriving stays when a save needs room", async (t) => {
  const { server, client, dir } = await serve(t);
  disk(t, 4 * MiB);
  const bytes = picture("slow", MiB);
  const part = sha256Hex(bytes);
  const { hostname, port } = new URL(server.url);
  const sending = request({
    hostname,
    port,
    method: "PUT",
    path: partPath("default", part),
    headers: { authorization: `Bearer ${bearer}`, "content-length": bytes.length },
  });
  const answered = once(sending, "response") as Promise<[IncomingMessage]>;
  sending.write(bytes.subarray(0, MiB / 2));
  const folder = join(dir, "parts", sha256Hex("default"));
  await until(async () =>
    (await readdir(folder).catch(() => [])).some((name) => name.endsWith(".part")),
  );
  // No part can make way, so the save is refused and the upload goes on.
  await assert.rejects(client.put({ id: "small", markdown: "x ".repeat(MiB) }), {
    code: "disk_full",
  });
  sending.end(bytes.subarray(MiB / 2));
  const [reply] = await answered;
  reply.resume();
  assert.equal(reply.statusCode, 200);
  assert.deepEqual(await readdir(folder), [part]);
});

test("a part is no larger than the server takes in one request", async (t) => {
  t.mock.method(process, "constrainedMemory", () => 4096 * MiB);
  const dir = await tempDir("media-in-parts-limit");
  const server = await startServer({ store: { dir }, embedder: "scripted", keys, bodyLimit: MiB });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  assert.equal((await client.describe()).partLimit, MiB);
  const film = Array.from({ length: 6 }, (_, i) => picture(`film ${i}`, 400 * 1024));
  assert.equal((await syncSource(client, pictures({ film }))).written, 1);
});

test("jobs that share a part each keep it", async (t) => {
  const { server } = await serve(t);
  const client = new GroveIndexClient({ url: server.url, key: bearer });
  const jobs: string[] = [];
  for (let round = 0; round < 8; round++) {
    const bytes = picture(`round ${round}`, 2000);
    const part = sha256Hex(bytes);
    const views = Array.from({ length: 6 }, (_, i) => ({
      view: `f${i}`,
      kind: "image" as const,
      sha256: part,
      part,
      at: 0,
      bytes: bytes.length,
    }));
    for (let k = 0; k < 4; k++) {
      const id = `r${round}-${k}`;
      // A job that is done has taken the part with it: the answer says so, and it is sent again.
      for (;;) {
        const put = await fetch(server.url + partPath("default", part), {
          method: "PUT",
          headers: { authorization: `Bearer ${bearer}` },
          body: bytes,
        });
        assert.equal(put.status, 200);
        const queued = await client.sync({
          origin: id,
          documents: [{ id, uri: id, version: "1", content: { sha256: id, views } }],
        });
        if (!("job" in queued)) {
          assert.deepEqual(queued.missing, [part]);
          continue;
        }
        jobs.push(queued.job);
        break;
      }
    }
  }
  for (const job of jobs) {
    const done = await waitForJob(client, job);
    assert.deepEqual([done.outcome, done.unread], ["committed", undefined]);
  }
});
