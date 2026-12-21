import assert from "node:assert/strict";
import type { FindQuery } from "../src/contract.ts";
import { it, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { RemoteIndex } from "../src/remote-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import type { ErrorBody } from "../src/wire.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const keyVariable = "GROVEINDEX_QUERY_CAPS_TEST";
process.env[keyVariable] = "test";

const queryCaps = {
  maxLimit: 2,
  maxLike: 2,
  maxLikeBytes: 4,
  maxCollections: 2,
  maxFilterTerms: 1,
  maxConcurrentReads: 1,
};

async function serve(t: TestContext) {
  const dir = await tempDir("query-caps");
  const open = (collection: string) =>
    LocalIndex.open({ dir, collection, fields: FOLDER_FIELDS, embedder: new ScriptedEmbedder() });
  const notes = await open("notes");
  const logs = await open("logs");
  const server = await startServer({ indexes: [notes, logs], keyVariable, queryCaps });
  t.after(async () => {
    await server.close();
    notes.close();
    logs.close();
    await cleanup(dir);
  });
  const remote = await RemoteIndex.open({ url: server.url, keyVariable, collection: "notes" });
  return { notes, logs, remote, url: server.url };
}

it("rejects query caps over HTTP before resolving examples, fields or collections", async (t) => {
  const { remote } = await serve(t);
  const cases: [keyof typeof queryCaps, FindQuery][] = [
    ["maxLimit", { limit: 3 }],
    ["maxLimit", { merge: { limit: 3, examples: [] } }],
    ["maxLike", { like: [{ id: "a" }, { id: "b" }, { id: "c" }] }],
    ["maxLikeBytes", { like: [{ uri: "é" }, { id: "abc" }] }],
    ["maxLikeBytes", { like: { image: Buffer.alloc(5).toString("base64") } }],
    ["maxLikeBytes", { like: { vector: [1, 2] } }],
    ["maxCollections", { collections: ["notes", "logs", "other"] }],
    ["maxFilterTerms", { where: "id=a", filter: [{ field: "id", op: "=", value: "a" }] }],
  ];
  for (const [cap, query] of cases) {
    await assert.rejects(remote.find(query), {
      code: "invalid_input",
      details: { cap, maximum: queryCaps[cap] },
    });
  }
  await assert.rejects(remote.exampleVector({ audio: Buffer.alloc(5).toString("base64") }), {
    code: "invalid_input",
    details: { cap: "maxLikeBytes", maximum: 4 },
  });
  assert.deepEqual((await remote.find({ where: "id=a" })).hits, []);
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
  const across = await remote.find({ ...query, collections: ["logs", "notes"] });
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
    const response = await fetch(url + "/v1/indexes/logs/status", {
      method: "POST",
      headers: { authorization: "Bearer test" },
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
