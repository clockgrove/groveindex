import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import type { StoreSpec } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import type { UpkeepWork } from "../src/telemetry.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until } from "./helpers/until.ts";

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

async function served(t: TestContext, store: StoreSpec) {
  const lines: string[] = [];
  const server = await startServer({
    store,
    embedder: new ScriptedEmbedder(),
    fields: { colour: "string" },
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
    work: { kind: string; table: string; latencyMs: number; behind: number }[];
  };
  assert.deepEqual(rest, { event: "upkeep" });
  assert.ok(Date.parse(time as string));
  const rows = work.find(({ table }) => table.startsWith("documents_"))!;
  assert.deepEqual(Object.keys(rows), ["kind", "table", "latencyMs", "behind"]);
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

/**
 * Stands in for a bucket, as pull requests test without a real one: it keeps objects by name and
 * honours the conditions of a write. `slow` answers how long a write of this object takes, and
 * `down` whether it fails.
 */
async function bucket(t: TestContext) {
  const objects = new Map<string, Buffer>();
  const put: { key: string; bytes: number }[] = [];
  const state = { slow: (_key: string) => 0, down: (_key: string) => false };
  const tag = (body: Buffer) => `"${createHash("md5").update(body).digest("hex")}"`;
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://bucket");
    const key = decodeURIComponent(url.pathname).split("/").slice(2).join("/");
    const held = objects.get(key);
    let body: Buffer = Buffer.concat(await request.toArray());
    const refused = (status: number, code: string) =>
      response.writeHead(status).end(`<Error><Code>${code}</Code></Error>`);
    if (url.searchParams.has("list-type")) {
      const prefix = url.searchParams.get("prefix") ?? "";
      const found = [...objects].filter(([name]) => name.startsWith(prefix));
      const items = found.map(
        ([name, { length }]) =>
          `<Contents><Key>${name}</Key><Size>${length}</Size><LastModified>${new Date().toISOString()}</LastModified></Contents>`,
      );
      return void response.end(
        `<ListBucketResult><IsTruncated>false</IsTruncated>${items.join("")}</ListBucketResult>`,
      );
    }
    if (url.searchParams.has("uploads"))
      return void response.end("<ListMultipartUploadsResult></ListMultipartUploadsResult>");
    if (request.method === "PUT") {
      const { "if-match": match, "if-none-match": none } = request.headers;
      if ((match && (!held || match !== tag(held))) || (none && held))
        return void refused(412, "PreconditionFailed");
      if (request.headers["content-encoding"]?.includes("aws-chunked")) {
        // Pieces of a hexadecimal length, a line's end and the bytes, up to one of none.
        const pieces: Buffer[] = [];
        for (let at = 0; ; ) {
          const end = body.indexOf("\r\n", at);
          const size = Number.parseInt(body.subarray(at, end).toString(), 16);
          if (!size) break;
          pieces.push(body.subarray(end + 2, end + 2 + size));
          at = end + 2 + size + 2;
        }
        body = Buffer.concat(pieces);
      }
      await sleep(state.slow(key));
      if (state.down(key)) return void refused(500, "InternalError");
      objects.set(key, body);
      put.push({ key, bytes: body.length });
      return void response.writeHead(200, { etag: tag(body) }).end();
    }
    if (request.method === "DELETE") {
      objects.delete(key);
      return void response.writeHead(204).end();
    }
    if (!held) return void refused(404, "NoSuchKey");
    response.writeHead(200, { etag: tag(held), "content-length": held.length });
    response.end(request.method === "HEAD" ? undefined : held);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const copy = {
    uri: "s3://lanternbucket/copy",
    options: {
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      region: "auto",
    },
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "KEY" },
    env: { ID: "a", KEY: "b" },
    savedInCopy: true,
  };
  return { copy, put, state };
}

it("logs a line for a publish that took more than 2 seconds, with no content", async (t) => {
  const s3 = await bucket(t);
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
  const s3 = await bucket(t);
  const dir = await tempDir("work-log-again");
  cleanupLast(t, dir);
  const { put, logged } = await served(t, { dir, copy: s3.copy });
  await put({ documents: documents(1) });
  s3.put.length = 0;
  const end = Date.now() + 5_000;
  s3.state.down = (key) => key.includes("/data/") && Date.now() < end;
  await put({ documents: documents(1, 1) });
  const [line, ...more] = logged("publish");
  assert.deepEqual(more, []);
  const { latencyMs, tries, files } = JSON.parse(line!) as Line & { tries: number; files: number };
  assert.ok(latencyMs > 2_000, line);
  assert.ok(tries > 1, line);
  // What each try sent, those that failed included.
  assert.equal(files, s3.put.filter(({ key }) => key !== "copy/current").length);
});
