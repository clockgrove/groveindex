import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mcpHttpHandler } from "../../src/mcp.ts";
import { checkedQuery, queryCaps as defaultCaps } from "../../src/query-caps.ts";
import { Tenant } from "../../src/tenant.ts";
import type { FindQuery } from "../../src/contract/find.ts";
import { it, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import type { ErrorBody } from "../../src/wire.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const keyVariable = "GROVEINDEX_QUERY_CAPS_TEST";
process.env[keyVariable] = bearer;

const queryCaps = {
  maxLimit: 2,
  maxWords: 3,
  maxLike: 2,
  maxLikeBytes: 4,
  maxCollections: 2,
  maxFilterTerms: 1,
  maxHeldIds: 2,
  maxConcurrentReads: 1,
};

async function serve(t: TestContext, blobs = false) {
  const dir = await tempDir("query-caps");
  const open = (collection: string) =>
    LocalIndex.open({ dir, collection, fields: FOLDER_FIELDS, embedder: new ScriptedEmbedder() });
  const notes = await open("notes");
  const logs = await open("logs");
  const server = await startServer({
    indexes: [notes, logs],
    keys,
    queryCaps,
    ...(blobs && { blobSource: { uri: dir } }),
  });
  t.after(async () => {
    await server.close();
    await notes.close();
    await logs.close();
    await cleanup(dir);
  });
  const remote = await openClient({ url: server.url, keyVariable, collection: "notes" });
  return { notes, logs, remote, url: server.url };
}

it("rejects query caps over HTTP before resolving examples, fields or collections", async (t) => {
  const { remote } = await serve(t);
  const cases: [keyof typeof queryCaps, FindQuery][] = [
    ["maxLimit", { limit: 3 }],
    ["maxLimit", { merge: { limit: 3, examples: [] } }],
    ["maxWords", { words: '"one two" three, four' }],
    ["maxWords", { words: "a".repeat(301) }],
    ["maxWords", { words: "one.two.three.four" }],
    ["maxWords", { words: '"one.two.three.four"' }],
    ["maxLike", { like: [{ id: "a" }, { id: "b" }, { id: "c" }] }],
    ["maxLikeBytes", { like: [{ uri: "é" }, { id: "abc" }] }],
    ["maxLikeBytes", { like: { image: Buffer.alloc(5).toString("base64") } }],
    ["maxLikeBytes", { like: { sha256: "a".repeat(64) } }],
    ["maxLikeBytes", { like: { vector: [1, 2] } }],
    ["maxFilterTerms", { where: "id=a", filter: [{ field: "id", op: "=", value: "a" }] }],
  ];
  for (const [cap, query] of cases) {
    await assert.rejects(remote.find(query), {
      code: "invalid_input",
      details: { cap, maximum: queryCaps[cap] },
    });
  }
  await assert.rejects(remote.findCollections(["notes", "logs", "notes"], {}), {
    code: "invalid_input",
    details: { cap: "maxCollections", maximum: queryCaps.maxCollections },
  });
  await assert.rejects(
    remote.findCollections(["notes", "logs"], {
      words: "one two three four",
      merge: { examples: [0] },
    }),
    { code: "invalid_input", details: { cap: "maxWords", maximum: queryCaps.maxWords } },
  );
  await assert.rejects(remote.exampleVector({ audio: Buffer.alloc(5).toString("base64") }), {
    code: "invalid_input",
    details: { cap: "maxLikeBytes", maximum: 4 },
  });
  await assert.rejects(remote.heldDocuments({ ids: ["a", "b", "c"] }), {
    code: "invalid_input",
    details: { cap: "maxHeldIds", maximum: 2 },
  });
  assert.deepEqual((await remote.find({ where: "id=a" })).hits, []);
});

it("takes 500 spaced words by default, and says how many a refused query has", () => {
  const words = (count: number, by: string) =>
    Array.from({ length: count }, (_, i) => `w${i}`).join(by);
  const caps = defaultCaps();
  assert.equal(checkedQuery(caps, { words: words(500, " ") }).limit, 20);
  for (const by of [" ", ".", "_", ":", "/"])
    assert.throws(() => checkedQuery(caps, { words: words(501, by) }), {
      code: "invalid_input",
      message: "Query exceeds maxWords: 501 is over the limit of 500.",
    });
});

it("pages every hit once through the remote client at the tenant maximum", async (t) => {
  const { notes, logs, remote } = await serve(t);
  const ids = ["a", "b", "c", "d", "e"];
  await notes.put(ids.map((id) => ({ id, markdown: "lantern " + id })));
  await logs.put({ id: "f", markdown: "lantern" });
  const query = { words: "lantern", mode: "keyword" } as const;
  const first = await remote.find(query);
  assert.equal(first.hits.length, 2);
  assert.ok(first.nextCursor);
  const second = await remote.find({ ...query, limit: 2, cursor: first.nextCursor });
  assert.equal(second.hits.length, 2);
  assert.ok(second.nextCursor);
  const last = await remote.find({ ...query, cursor: second.nextCursor });
  assert.equal(last.nextCursor, undefined);
  const hits = [...first.hits, ...second.hits, ...last.hits];
  assert.deepEqual(hits.map((h) => h.id).sort(), ids);
  assert.deepEqual(
    hits.map((h) => h.rank),
    [1, 2, 3, 4, 5],
  );
  assert.deepEqual(
    [...new Set(hits.flatMap((h) => h.signals.map((s) => s.signal)))],
    ["words-fulltext"],
  );
  const across = await remote.findCollections(["logs", "notes"], query);
  assert.deepEqual(
    across.indexes.map((i) => i.collection),
    ["logs", "notes"],
  );
  assert.equal(across.hits.length, 2);
  assert.ok(across.nextCursor);
});

it("limits overlapping reads across collections, isolates tenants and releases slots", async (t) => {
  const { notes, remote, url } = await serve(t);
  const other = await serve(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const find = notes.find.bind(notes);
  t.mock.method(notes, "find", async (...args: Parameters<typeof find>) => {
    entered.resolve();
    await release.promise;
    return find(...args);
  });
  const pending = remote.find({});
  await entered.promise;
  try {
    const response = await fetch(url + "/v1/collections/logs/status", {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
    });
    assert.equal(response.status, 429);
    const { error } = (await response.json()) as ErrorBody;
    assert.equal(error.code, "quota_exceeded");
    assert.deepEqual(error.details, { retryAfterMs: 100 });
    await assert.rejects(remote.find({}), {
      code: "quota_exceeded",
      details: { retryAfterMs: 100 },
    });
    assert.equal((await other.remote.status()).documents, 0);
  } finally {
    release.resolve();
    await pending;
  }
  await assert.rejects(remote.find({ where: "unknown=field" }), { code: "invalid_input" });
  assert.equal((await remote.status()).documents, 0);
});

it("counts decoded media bytes despite base64 whitespace", async (t) => {
  const { remote } = await serve(t);
  const image = Buffer.from("tree").toString("base64");
  const plain = await remote.exampleVector({ image });
  assert.ok(plain);
  assert.deepEqual(await remote.exampleVector({ image: image + "\r\n" }), plain);
});

it("admits held view lookups during blob sync as tenant reads", async (t) => {
  const { remote, notes } = await serve(t, true);
  const release = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const status = notes.status.bind(notes);
  t.mock.method(notes, "status", async () => {
    entered.resolve();
    await release.promise;
    return status();
  });
  const pending = remote.status();
  await entered.promise;
  try {
    const sha256 = "a".repeat(64);
    await assert.rejects(
      remote.sync({
        documents: [
          {
            id: "tree",
            uri: "doc://tree",
            version: "1",
            fields: {},
            content: { sha256, views: [{ view: "image", mediaType: "image/png", sha256 }] },
          },
        ],
      }),
      { code: "quota_exceeded", details: { retryAfterMs: 100 } },
    );
  } finally {
    release.resolve();
    await pending;
  }
});

it("admits MCP reads and checks count and cumulative bytes before opening more files", async (t) => {
  const folder = await tempDir("caps-mcp");
  const tenant = await Tenant.open({
    store: { dir: folder },
    embedder: "scripted",
    queryCaps,
    mcpForIndex: (index) => mcpHttpHandler(() => ({ folder, index: async () => index })),
  });
  t.after(async () => {
    await tenant.close();
    await cleanup(folder);
  });
  const ask = async (args: object) => {
    const response = await tenant.mcp!(
      new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "find", arguments: args },
        }),
      }),
    );
    const { result } = (await response.json()) as { result: { content: { text: string }[] } };
    return JSON.parse(result.content[0]!.text).error;
  };
  const find = (...files: string[]) => ask({ like: files.map((file) => ({ file })) });
  const missing = "missing.jpg";
  await tenant.read(async () => {
    const error = await find(missing);
    assert.equal(error.code, "quota_exceeded");
    assert.deepEqual(error.details, { retryAfterMs: 100 });
  });
  assert.deepEqual((await find(missing, missing, missing)).details, { cap: "maxLike", maximum: 2 });
  await writeFile(join(folder, "large.jpg"), "trees");
  assert.deepEqual((await find("large.jpg", missing)).details, { cap: "maxLikeBytes", maximum: 4 });
  await writeFile(join(folder, "one.jpg"), "one");
  assert.deepEqual((await find("one.jpg", "one.jpg")).details, { cap: "maxLikeBytes", maximum: 4 });
  assert.equal(await find("one.jpg"), undefined);
  const words = "one two three four";
  for (const like of [undefined, [{ file: "one.jpg" }]])
    assert.deepEqual((await ask({ words, like })).details, { cap: "maxWords", maximum: 3 });
});
