import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GroveIndexClient } from "../../src/client.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { findAcross } from "../../src/find-across.ts";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { waitForJob } from "../../src/portable.ts";
import { type Reranker, rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { DEFAULT_KEY_VARIABLE } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

class Waiting extends ScriptedEmbedder {
  answer = async () => {};
  embedQueries(words: string[]) {
    return super.embedTexts(words);
  }
  override async embedTexts(texts: string[]) {
    await this.answer();
    return super.embedTexts(texts);
  }
}

const words = "silver lantern";
const note = (id: string, markdown = words) => ({ id, markdown });

async function folder(t: TestContext, collection = "default", reranker?: Reranker) {
  const dir = await tempDir("pending-vectors");
  cleanupLast(t, dir);
  const embedder = new Waiting();
  const index = await LocalIndex.open({ dir, collection, embedder, fields: {}, reranker });
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  t.after(async () => {
    gate.resolve();
    await index.close();
  });
  const hold = async (...documents: ReturnType<typeof note>[]) => {
    embedder.answer = () => {
      started.resolve();
      return gate.promise;
    };
    const { job } = await index.submit({ documents });
    await until(async () => (await index.job(job)).wordsOnly === documents.length);
    await started.promise;
    return job;
  };
  return { dir, index, embedder, hold, release: gate.resolve };
}

test("bounded ledger reads for 300 committed documents", async (t) => {
  const { index, hold } = await folder(t);
  await hold(...Array.from({ length: 300 }, (_, i) => note(String(i), "lantern" + i)));
  const ledger = (await index.lanceStore!.ledger())!;
  const count = t.mock.method(ledger, "pendingVectors");
  const lookup = t.mock.method(ledger, "pendingVectorIds");
  const prepare = t.mock.method(ledger["db"], "prepare");
  const result = await index.find({ words: "lantern42" });
  assert.equal(result.pendingVectors, 300);
  assert.deepEqual(
    result.hits.map((h) => h.id),
    ["42"],
  );
  assert.equal(count.mock.callCount(), 1);
  assert.deepEqual(
    lookup.mock.calls.map((c) => c.arguments),
    [["default", ["42"]]],
  );
  const reads = prepare.mock.calls
    .map((c) => c.arguments[0])
    .filter((sql) => /FROM documents\b/.test(sql));
  assert.equal(reads.length, 2);
  assert.match(reads[0]!, /count\(\*\)/);
  assert.match(reads[1]!, /id IN/);
});

test("equal scores for identical text with and without vectors", async (t) => {
  const { index, hold } = await folder(t);
  await index.put(note("A"));
  // Keep the vector pass busy so B cannot immediately reuse A's cached vector.
  await hold(note("busy", "unrelated"));
  await hold(note("B"));
  const result = await index.find({ words });
  assert.equal(result.pendingVectors, 2);
  assert.equal(result.hits.length, 2);
  const a = result.hits.find((h) => h.id === "A")!;
  const b = result.hits.find((h) => h.id === "B")!;
  assert.ok(Math.abs(a.score - b.score) <= 1e-9);
  assert.deepEqual(
    b.signals.map((s) => s.signal),
    ["words-fulltext"],
  );
  assert.deepEqual(a.signals.map((s) => s.signal).sort(), ["words-fulltext", "words-text"]);
});

test("ideal and partial keyword parts are not discounted", async (t) => {
  const { index, hold } = await folder(t);
  await hold(note("B"));
  assert.equal((await index.find({ words })).hits[0]?.score, 1);
  assert.equal((await index.find({ words: "lantern meadow" })).hits[0]?.score, 0.5);
});

test("unrelated words do not find a pending document", async (t) => {
  const { index, hold } = await folder(t);
  await hold(note("B"));
  assert.deepEqual((await index.find({ words: "meadow" })).hits, []);
});

test("reranker reads the pending passage", async (t) => {
  const seen: string[] = [];
  const { index, hold } = await folder(
    t,
    "default",
    rerankerOf(async (_, texts) => {
      seen.push(...texts);
      return texts.map(() => 1);
    }),
  );
  await hold(note("B"));
  await index.find({ words });
  assert.deepEqual(
    seen.map((text) => text.trim()),
    [words],
  );
});

test("completion restores mixed scoring and omits the count", async (t) => {
  const { index, hold, release } = await folder(t);
  const job = await hold(note("B"));
  const query = { words: "lantern meadow" };
  assert.equal((await index.find(query)).hits[0]?.score, 0.5);
  release();
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  const result = await index.find(query);
  assert.equal("pendingVectors" in result, false);
  assert.equal("pendingVectors" in (await index.status()), false);
  assert.equal(result.hits[0]?.score, 0.75);
});

test("failure counts through cleanup until resend or removal", async (t) => {
  const { index, embedder } = await folder(t);
  embedder.answer = async () => {
    throw new GroveIndexError("invalid_input", "refused");
  };
  const { job } = await index.submit({ documents: [note("B"), note("C", "orchard")] });
  assert.equal((await waitForJob(index, job)).outcome, "failed");
  const ledger = (await index.lanceStore!.ledger())!;
  ledger.forget(Date.now() + 1);
  assert.equal(ledger.job(job), undefined);
  assert.equal((await index.find({ words })).pendingVectors, 2);
  await index.remove(["C"]);
  assert.equal((await index.status()).pendingVectors, 1);
  embedder.answer = async () => {};
  const retry = await index.submit({ documents: note("B") });
  assert.equal((await waitForJob(index, retry.job)).outcome, "committed");
  assert.equal("pendingVectors" in (await index.find({ words })), false);
});

test("merged counts include each reporting index once", async (t) => {
  const a = await folder(t, "a"),
    b = await folder(t, "b"),
    c = await folder(t, "c");
  await a.hold(note("A"));
  await b.hold(note("B"), note("C"));
  const indexes = [a.index, b.index, c.index];
  assert.equal((await findAcross(indexes, { words })).pendingVectors, 3);
  assert.equal((await findAcross(indexes, {})).pendingVectors, 3);
});

test("surfaces carry the collection count through HTTP, client, MCP and CLI", async (t) => {
  const { dir, index, hold, release } = await folder(t);
  await hold(note("B"), note("C", "orchard"));
  const server = await startServer({ indexes: [index], keys });
  const remote = new GroveIndexClient({ url: server.url, key: bearer, collection: "default" });
  const mcp = createMcpServer({ folder: "/unused", index: async () => remote });
  const client = new Client({ name: "test", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    assert.equal((await remote.find({ words })).pendingVectors, 2);
    assert.equal((await remote.status()).pendingVectors, 2);
    await Promise.all([mcp.connect(a), client.connect(b)]);
    const answer = await client.callTool({ name: "find", arguments: { words } });
    assert.ok(
      answer.structuredContent &&
        typeof answer.structuredContent === "object" &&
        "pendingVectors" in answer.structuredContent,
    );
    assert.equal(answer.structuredContent.pendingVectors, 2);
    const cli = async (...args: string[]) =>
      (
        await promisify(execFile)(
          process.execPath,
          ["src/cli.ts", "--server", server.url, ...args],
          { env: { ...process.env, XDG_CACHE_HOME: dir, [DEFAULT_KEY_VARIABLE]: bearer } },
        )
      ).stdout;
    assert.equal(JSON.parse(await cli("find", words, "--json")).pendingVectors, 2);
    assert.deepEqual(
      (await cli("find", words))
        .split("\n")
        .filter((line) => line.startsWith("note:") && line.includes("vectors")),
      ["note: documents waiting for vectors: 2"],
    );
    assert.match(await cli("status"), /^pendingVectors: 2$/m);
  } finally {
    release();
    await client.close();
    await mcp.close();
    await server.close();
  }
});
