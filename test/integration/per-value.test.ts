import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GroveIndexClient } from "../../src/client.ts";
import type { FindResult } from "../../src/contract/find.ts";
import { findAcross } from "../../src/find-across.ts";
import { LocalIndex } from "../../src/local.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { rerankerOf } from "../../src/rerank.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { syncSource } from "../../src/sync-source.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const perValue = { field: "folder", limit: 2 };
const keyword = { words: "garden", mode: "keyword" as const };
const ids = (hits: { id: string }[]) => hits.map((h) => h.id);

async function open(
  t: TestContext,
  collection = "default",
  reranker?: ReturnType<typeof rerankerOf>,
) {
  const dir = await tempDir("per-value");
  const index = await LocalIndex.open({
    dir,
    collection,
    fields: { folder: "string", tags: "strings" },
    embedder: new ScriptedEmbedder(),
    reranker,
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return index;
}

async function populate(index: LocalIndex, n = 12) {
  await index.put(
    Array.from({ length: n + 3 }, (_, i) => ({
      id: String(i).padStart(3, "0"),
      markdown: i < n ? "garden garden garden" : "a garden beside the old stone wall",
      fields: { folder: i < n ? "same" : String(i) },
    })),
  );
}

it("dominant value leaves room for all three lower matches", async (t) => {
  const index = await open(t);
  await populate(index);
  const all = (await index.find({ ...keyword, limit: 15 })).hits;
  assert.equal(all.length, 15);
  assert.ok(all.slice(0, 12).every((h) => h.fields.folder === "same"));
  const page = await index.find({ ...keyword, limit: 10, perValue });
  assert.deepEqual(
    page.hits,
    [...all.slice(0, 2), ...all.slice(12)].map((h, i) => ({ ...h, rank: i + 1 })),
  );
  assert.equal(page.nextCursor, undefined);
});

it("reranked tenth hit takes the first place before the cap and page cut", async (t) => {
  const index = await open(
    t,
    "default",
    rerankerOf(async (_, texts) => texts.map((_, i) => Number(i === 9))),
  );
  await populate(index);
  const fused = await index.find({ ...keyword, limit: 15, merge: { limit: 15, examples: [] } });
  const page = await index.find({ ...keyword, perValue: { ...perValue, limit: 1 }, limit: 2 });
  assert.deepEqual(ids(page.hits), [fused.hits[9]!.id, fused.hits[12]!.id]);
});

it("paging reaches beyond the first pool without repeating a value allowance", async (t) => {
  const index = await open(t);
  await populate(index, 112);
  const all = await index.find({ ...keyword, limit: 115 });
  const query = { ...keyword, limit: 2, perValue };
  const first = await index.find(query);
  assert.ok(first.nextCursor);
  const second = await index.find({ ...query, cursor: first.nextCursor });
  assert.ok(second.nextCursor);
  const third = await index.find({ ...query, cursor: second.nextCursor });
  assert.deepEqual(
    ids([...first.hits, ...second.hits, ...third.hits]),
    ids([...all.hits.slice(0, 2), ...all.hits.slice(112)]),
  );
  assert.equal(third.nextCursor, undefined);
});

it("missing values are unlimited and only retained hits consume array members", async (t) => {
  const index = await open(t);
  await index.put(
    [["a", "a"], ["a", "b"], ["b"], [], undefined, undefined].map((tags, i) => ({
      id: String(i),
      markdown: "garden",
      ...(tags && { fields: { tags } }),
    })),
  );
  const result = await index.find({ perValue: { field: "tags", limit: 1 } });
  assert.deepEqual(ids(result.hits), ["0", "2", "3", "4", "5"]);
});

it("invalid limits and undeclared fields name perValue", async (t) => {
  const index = await open(t);
  for (const rule of [
    { field: "unknown", limit: 1 },
    { ...perValue, limit: 0 },
    { ...perValue, limit: 1.5 },
  ])
    await assert.rejects(index.find({ ...keyword, perValue: rule }), {
      code: "invalid_input",
      message: /perValue/,
    });
});

it("uncapped searches retain every match and its raw keyword score", async (t) => {
  const index = await open(t);
  await populate(index);
  const { hits } = await index.find(keyword);
  assert.deepEqual(
    ids(hits).sort(),
    Array.from({ length: 15 }, (_, i) => String(i).padStart(3, "0")),
  );
  assert.ok(hits[0]!.score > hits[12]!.score);
  for (const [i, hit] of hits.entries()) {
    assert.equal(hit.rank, i + 1);
    assert.equal(hit.score, hit.signals[0]!.score);
  }
});

it("merged searches count a value once across collections", async (t) => {
  const indexes = [await open(t, "one"), await open(t, "two")];
  for (const index of indexes) await populate(index, 3);
  for (const query of [{}, keyword]) {
    const result = await findAcross(indexes, { ...query, perValue: { ...perValue, limit: 1 } });
    assert.deepEqual(result.hits.map((h) => h.fields.folder).sort(), ["3", "4", "5", "same"]);
  }
});

it("sidecar values count equally in local and merged searches", async (t) => {
  const one = await open(t, "one");
  const two = await open(t, "two");
  for (const index of [one, two]) {
    await syncSource(index, {
      async list() {
        return ["a", "b", "c"].map((id) => ({
          id,
          uri: id,
          path: id,
          version: "1",
          sidecar: { folder: 2 },
        }));
      },
      async load(doc) {
        return { bytes: Buffer.from(doc.id), views: [] };
      },
    });
  }
  const local = await one.find({ perValue });
  assert.deepEqual(
    local.hits.map((h) => h.fields.folder),
    [2, 2],
  );
  assert.deepEqual((await findAcross([one, two], { perValue })).hits, local.hits);
});

it("filter-only merges grow reads and fetch details only for retained hits", async (t) => {
  const one = await open(t, "one");
  const two = await open(t, "two");
  await populate(one, 120);
  await populate(two, 120);
  const reads = [one, two].map((index) => t.mock.method(index, "find"));
  const query = { perValue: { ...perValue, limit: 1 }, limit: 4, passages: 1, context: 100 };
  const result = await findAcross([one, two], query);
  assert.deepEqual(ids(result.hits), ["000", "120", "121", "122"]);
  assert.equal(result.nextCursor, undefined);
  assert.ok(result.hits.every((hit) => hit.passages?.length && hit.context?.length));
  for (const read of reads) assert.ok(read.mock.callCount() <= 5);
  const detailed = reads.flatMap((read) =>
    read.mock.calls.filter((c) => c.arguments[0].passages || c.arguments[0].context),
  );
  assert.equal(detailed.length, 1);
  assert.deepEqual(detailed[0]!.arguments[0].filter?.at(-1), {
    field: "id",
    op: "in",
    value: ids(result.hits),
  });
});

it("surfaces return the same IDs and scores through HTTP, client, CLI and MCP", async (t) => {
  const index = await open(t);
  await populate(index);
  const query = { words: "garden", perValue, limit: 10 };
  const project = (hits: { id: string; score: number }[]) => hits.map((h) => [h.id, h.score]);
  const expected = project((await index.find(query)).hits);
  assert.equal(expected.length, 5);
  const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
  const remote = new GroveIndexClient({ url: server.url, key: bearer, collection: "default" });
  const client = new Client({ name: "test", version: "1" });
  try {
    const post = async (body: object) =>
      fetch(server.url + "/v1/collections/default/find", {
        method: "POST",
        headers: { authorization: "Bearer " + bearer, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const response = await post(query);
    assert.equal(response.status, 200);
    const resultBody = (await response.json()) as FindResult;
    assert.deepEqual(project(resultBody.hits), expected);
    await assert.rejects(remote.find({ ...query, perValue: { ...perValue, limit: 0 } }), {
      code: "invalid_input",
      message: /perValue/,
    });
    assert.deepEqual(project((await remote.find(query)).hits), expected);
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "src/cli.ts",
        "find",
        "garden",
        "--server",
        server.url,
        "--server-key-env",
        "GIDX_TEST_READ",
        "--per-value",
        "folder=2",
        "--limit",
        "10",
        "--json",
      ],
      { env: { ...process.env, GIDX_TEST_READ: bearer } },
    );
    assert.deepEqual(project(JSON.parse(stdout).hits), expected);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createMcpServer({ folder: ".", index: async () => remote }).connect(a);
    await client.connect(b);
    const result = await client.callTool({ name: "find", arguments: query });
    const hits = JSON.parse((result.content as { text: string }[])[0]!.text).hits;
    assert.deepEqual(
      hits.map((h: { shared: { id: string }; score: number }) => [h.shared.id, h.score]),
      expected,
    );
    const schema = JSON.parse(await readFile("docs/openapi.json", "utf8"));
    for (const name of ["FindRequest", "FindCollectionsRequest"]) {
      const option = schema.components.schemas[name].properties.perValue;
      assert.equal(option.properties.limit.type, "integer");
      assert.deepEqual(option.required, ["field", "limit"]);
    }
  } finally {
    await client.close();
    await server.close();
  }
});
