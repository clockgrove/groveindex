import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { it, type TestContext } from "node:test";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3";
import { BucketCopy, create } from "../../src/bucket-copy.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { noted } from "../../src/lance-store/work.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { openStore, type StoreSpec } from "../../src/open-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { slots } from "../../src/several.ts";
import type { UpkeepWork } from "../../src/telemetry.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

type Line = Record<string, unknown> & { event: string; latencyMs: number };

/** What a document holds, and the name of the bucket. No line may have any of it. */
const CONTENT = /quillon|cobalt|vermilion|lanternbucket/;
/** Eight passages each: a hundred such documents are more than an upkeep leaves outside the text index. */
const markdown = Array.from({ length: 8 }, (_, i) => `# Part ${i}\n\nA cobalt line.`).join("\n\n");
const documents = (count: number, from = 0) =>
  Array.from({ length: count }, (_, i) => ({
    id: `quillon-${from + i}`,
    markdown,
    fields: { colour: "vermilion" },
  }));

/** Serves the index of a folder, or one that is open already. */
async function served(t: TestContext, from: StoreSpec | LocalIndex) {
  const lines: string[] = [];
  const server = await startServer({
    ...(from instanceof LocalIndex
      ? { indexes: [from] }
      : { store: from, embedder: new ScriptedEmbedder(), fields: { colour: "string" } }),
    keys,
    log: (line) => lines.push(line),
  });
  t.after(() => server.close());
  const put = async (body: object) => {
    const response = await fetch(`${server.url}/v1/collections/default/put`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify(body),
    });
    assert.ok(response.ok, await response.text());
  };
  const logged = (event: string) =>
    lines.filter((line) => (JSON.parse(line) as Line).event === event);
  return { put, logged };
}

it("logs a line for an upkeep that changed something, with no content", async (t) => {
  const dir = await tempDir("work-log");
  cleanupLast(t, dir);
  const { put, logged } = await served(t, { dir });
  await put({ documents: documents(1) });
  // One row waits, which is no work for an upkeep.
  assert.deepEqual(logged("upkeep"), []);
  await put({ documents: documents(100, 1) });
  await until(async () => logged("upkeep").length > 0);
  const [line] = logged("upkeep");
  const { time, latencyMs, work, ...rest } = JSON.parse(line!) as Line & {
    work: { kind: string; table: string; startedAt: number; latencyMs: number; behind: number }[];
  };
  assert.deepEqual(rest, { event: "upkeep" });
  assert.ok(Date.parse(time as string));
  const rows = work.find(({ table }) => table.startsWith("documents_"))!;
  assert.deepEqual(Object.keys(rows), ["kind", "table", "startedAt", "latencyMs", "behind"]);
  assert.ok(rows.startedAt > 0 && rows.startedAt <= Date.parse(time as string));
  // The first upkeep of a program deletes what an earlier one left, and so takes in the new rows.
  assert.equal(rows.kind, "indexes");
  // More than may wait, and of each document a row of its own and one for each passage at most.
  assert.ok(rows.behind > 500 && rows.behind <= 909, line);
  assert.ok(rows.latencyMs > 0 && rows.latencyMs <= latencyMs, line);
  assert.doesNotMatch(line!, CONTENT);
});

/** The rows outside the text index of the documents table. */
async function outside(store: LanceStore) {
  const table = (await store["table"](store.layout.rowsName, "read"))!;
  const text = (await table.listIndices()).find(({ columns }) => columns[0] === "_searchText")!;
  return (await table.indexStats(text.name))!.numUnindexedRows;
}

it("tells the kinds of an upkeep's work apart, and nothing of an upkeep that changed nothing", async (t) => {
  const dir = await tempDir("work-log-kinds");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
  t.after(() => index.close());
  let told: UpkeepWork[][] = [];
  store.onUpkeep = (_ms, work) => told.push(work);
  const { rowsName } = store.layout;
  const kinds = () => told.flat().flatMap((w) => (w.table === rowsName ? [w.kind] : []));

  // A program's first upkeep also deletes what an earlier one left.
  await index.put([{ id: "a", markdown: "one" }]);
  await store.optimize();
  told = [];
  await index.put([{ id: "b", markdown: "two" }]);
  const waiting = await outside(store);
  assert.ok(waiting >= 2, "the document's own row and its passage's");
  await store.optimize();
  assert.deepEqual(kinds(), ["indexes"]);
  assert.equal(told.flat().find(({ table }) => table === rowsName)!.behind, waiting);

  // LanceDB merges only files whose rows the indexes hold alike, so these two wait until now.
  told = [];
  await store.optimize();
  assert.deepEqual(kinds(), ["merge"]);

  told = [];
  await store.optimize();
  assert.deepEqual(told, [], "there was nothing to do");

  told = [];
  await index.remove("a");
  await index.finishRemoval({ now: true });
  assert.deepEqual([...new Set(kinds())], ["erasure", "versions"]);

  told = [];
  await index.put([{ id: "c", markdown: "three" }]);
  const table = (await store["table"](rowsName, "read"))!;
  const lost = t.mock.method(table, "optimize", async () => {
    lost.mock.restore();
    throw new Error("Retryable commit conflict for version 9");
  });
  await store.optimize();
  const [first] = told;
  assert.equal(first!.find(({ table }) => table === rowsName)!.failed, true);
  assert.ok(told.length > 1, "it ran again");
});

it("tells of an upkeep that only takes new vectors into the cache's indexes", async (t) => {
  const dir = await tempDir("work-log-cache");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  const cache = (from: number, count: number) =>
    store.cacheVectors(
      "/c/e",
      Array.from({ length: count }, (_, i) => ({
        sha256: `h${from + i}`,
        view: "",
        vec: new Float32Array([1, from + i]),
      })),
    );
  await cache(0, 1);
  await store.optimize();
  const told: UpkeepWork[] = [];
  store.onUpkeep = (_ms, work) => told.push(...work);
  // More than may wait outside the indexes, and fewer than make it merge files.
  await cache(1, 600);
  store.upkeepSoon();
  await until(async () => told.length > 0);
  assert.deepEqual(
    told.map(({ kind, table, behind }) => ({ kind, table, behind })),
    [{ kind: "indexes", table: "vectors", behind: 600 }],
  );
});

it("omits the backlog when a listed text index has no statistics", async (t) => {
  const dir = await tempDir("work-log-stats");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const index = await LocalIndex.open({ dir, embedder, fields: {} });
  t.after(() => index.close());
  await index.put([{ id: "a", markdown: "one" }]);
  const store = index.lanceStore!;
  const table = store.documentsTable;
  const rows = (await store["table"](table, "read"))!;
  const stats = t.mock.method(rows, "indexStats", async () => undefined);
  const work: UpkeepWork[] = [];
  await noted(work, { kind: "indexes", table, t: rows }, async () => true);
  // The index's own upkeep may ask as well.
  assert.ok(stats.mock.callCount() > 0);
  assert.ok(!("behind" in work[0]!));
});

it("gives no waiting rows for a table that is gone, and none at all when they cannot be counted", async (t) => {
  const dir = await tempDir("work-log-gone");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
  t.after(() => store.close());
  await store.cacheVectors("/c/e", [{ sha256: "h", view: "", vec: new Float32Array([1, 0]) }]);
  const told: UpkeepWork[] = [];
  store.onUpkeep = (_ms, work) => told.push(...work);
  // What a takeover leaves of a table that the writer before had dropped, and of one that is there.
  const kept = async (path: string) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), "rows");
    const db = new DatabaseSync(join(dir, "ledger.db"));
    db.prepare("INSERT INTO kept VALUES (?, 1)").run(path);
    db.close();
  };
  await kept("gone.lance/data/1.lance");
  await store.erase();
  assert.deepEqual(
    told.map(({ kind, table, behind }) => ({ kind, table, behind })),
    [{ kind: "versions", table: "gone", behind: 0 }],
  );

  told.length = 0;
  await kept("vectors.lance/data/old.lance");
  const table = (await store["table"]("vectors", "read"))!;
  t.mock.method(table, "listIndices", async () => {
    throw new Error("unreadable");
  });
  await store.erase();
  const [vectors] = told;
  assert.equal(vectors!.table, "vectors");
  assert.ok(!("behind" in vectors!));
});

/**
 * Stands in for a bucket, as pull requests test without a real one. It answers the commands of the
 * S3 client in its place, so no request is written or read here: it keeps objects by name and
 * honours the conditions of a write. `slow` answers how long a write of this object takes, and
 * `down` whether it fails.
 */
function bucket(t: TestContext) {
  const objects = new Map<string, Buffer>();
  const put: { key: string; bytes: number }[] = [];
  const now = performance.now.bind(performance);
  let elapsed = 0;
  t.mock.method(performance, "now", () => now() + elapsed);
  const state = { slow: (_key: string) => 0, down: (_key: string) => false };
  const $metadata = {};
  const tag = (body: Buffer) => `"${createHash("md5").update(body).digest("hex")}"`;
  const refused = (name: string, httpStatusCode: number) =>
    new S3ServiceException({ name, $fault: "client", $metadata: { httpStatusCode } });
  const answer = async (command: unknown) => {
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "" } = command.input;
      const found = [...objects].filter(([name]) => name.startsWith(Prefix));
      const LastModified = new Date();
      const Contents = found.map(([Key, { length }]) => ({ Key, Size: length, LastModified }));
      return { $metadata, IsTruncated: false, Contents };
    }
    if (command instanceof ListMultipartUploadsCommand) return { $metadata };
    if (command instanceof PutObjectCommand) {
      const { Key: key, Body, IfMatch, IfNoneMatch } = command.input;
      const body = typeof Body === "string" ? Buffer.from(Body) : await buffer(Body as Readable);
      elapsed += state.slow(key!);
      if (state.down(key!)) throw refused("InternalError", 500);
      const held = objects.get(key!);
      if ((IfMatch && (!held || IfMatch !== tag(held))) || (IfNoneMatch && held))
        throw refused("PreconditionFailed", 412);
      objects.set(key!, body);
      put.push({ key: key!, bytes: body.length });
      return { $metadata, ETag: tag(body) };
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
      return { $metadata };
    }
    if (command instanceof HeadObjectCommand || command instanceof GetObjectCommand) {
      const held = objects.get(command.input.Key!);
      if (!held) throw refused("NoSuchKey", 404);
      const found = { $metadata, ETag: tag(held), ContentLength: held.length };
      return command instanceof HeadObjectCommand
        ? found
        : {
            ...found,
            Body: Object.assign(Readable.from([held], { objectMode: false }), {
              transformToByteArray: async () => held,
            }),
          };
    }
    throw new Error(`The stand-in for a bucket knows no ${(command as object).constructor.name}.`);
  };
  t.mock.method(S3Client.prototype, "send", answer);
  const copy = {
    uri: "s3://lanternbucket/copy",
    options: { region: "auto" },
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "KEY" },
    env: { ID: "a", KEY: "b" },
    savedInCopy: true,
  };
  return { copy, put, state };
}

it("logs a line for a publish that took more than 2 seconds, with no content", async (t) => {
  const s3 = bucket(t);
  const dir = await tempDir("work-log-publish");
  cleanupLast(t, dir);
  const { put, logged } = await served(t, { dir, copy: s3.copy });
  await put({ documents: documents(1) });
  assert.deepEqual(logged("publish"), [], "a quick one has none");

  s3.put.length = 0;
  s3.state.slow = (key) => (key.includes("/data/") ? 2_100 : 0);
  await put({ documents: documents(20, 1) });
  s3.state.slow = () => 0;
  const [line, ...more] = logged("publish");
  assert.ok(line, "the save was answered after its publish");
  assert.deepEqual(more, []);
  const { time, latencyMs, ...sent } = JSON.parse(line) as Line;
  assert.ok(Date.parse(time as string));
  assert.ok(latencyMs > 2_000, line);
  const files = s3.put.filter(({ key }) => key !== "copy/current");
  const largest = files.reduce((a, b) => (b.bytes > a.bytes ? b : a));
  const kinds = [
    ["data", "/data/"],
    ["index", "/_indices/"],
    ["manifest", "/_versions/"],
    ["ledger", "copy/ledger/"],
  ] as const;
  assert.deepEqual(sent, {
    event: "publish",
    files: files.length,
    bytes: files.reduce((sum, { bytes }) => sum + bytes, 0),
    largest: {
      kind: kinds.find(([, part]) => largest.key.includes(part))![0],
      bytes: largest.bytes,
    },
  });
  assert.doesNotMatch(line, CONTENT);
});

it("logs one line for a publish that was tried again, over all of its tries", async (t) => {
  const s3 = bucket(t);
  const open = BucketCopy.open;
  t.mock.method(BucketCopy, "open", (options: Parameters<typeof open>[0]) =>
    open({ ...options, retryMs: 10 }),
  );
  const dir = await tempDir("work-log-again");
  cleanupLast(t, dir);
  const { put, logged } = await served(t, { dir, copy: s3.copy });
  await put({ documents: documents(1) });
  s3.put.length = 0;
  // Spend the slow interval in the failed try so resetting latency on retry loses it.
  let failed = false;
  s3.state.slow = (key) => (!failed && key.includes("/data/") ? 5_000 : 0);
  s3.state.down = (key) => {
    if (failed || !key.includes("/data/")) return false;
    failed = true;
    return true;
  };
  await put({ documents: documents(1, 1) });
  const [line, ...more] = logged("publish");
  assert.deepEqual(more, []);
  const { latencyMs, tries, files } = JSON.parse(line!) as Line & { tries: number; files: number };
  assert.ok(latencyMs > 2_000, line);
  assert.ok(tries > 1, line);
  // What each try sent, those that failed included.
  assert.equal(files, s3.put.filter(({ key }) => key !== "copy/current").length);
});

it("logs a slow publish of an index that was open before its server", async (t) => {
  const s3 = bucket(t);
  const dir = await tempDir("work-log-open");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const fields = { colour: "string" } as const;
  const store = await openStore({ dir, copy: s3.copy }, { embedder, fields });
  const index = await LocalIndex.open({ store, embedder, fields, dir });
  t.after(() => index.close());
  const { put, logged } = await served(t, index);
  await put({ documents: documents(1) });
  s3.state.slow = (key) => (key.includes("/data/") ? 2_100 : 0);
  await put({ documents: documents(1, 1) });
  s3.state.slow = () => 0;
  // The save is one publish. What an upkeep changed beside it can be another.
  assert.ok(logged("publish").length > 0, "the save was answered after its publish");
});

it("counts no file for uploaded that a publish finds in the bucket", async (t) => {
  const s3 = bucket(t);
  const place = copyBucket(s3.copy);
  t.after(() => place.close());
  const from = Buffer.from("rows");
  const upload = { key: "a.lance/data/1.lance", size: from.length, from };
  const o = { slot: slots(1) };
  assert.equal(await create(place, upload, o), true);
  assert.equal(await create(place, upload, o), false, "the bucket refused it");
  assert.equal(await create(place, upload, { ...o, check: true }), false);
  assert.equal(s3.put.length, 1);
});
