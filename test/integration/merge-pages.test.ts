import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { findAcross } from "../../src/find-across.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { Tenant } from "../../src/tenant.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const keyVariable = "GROVEINDEX_MERGE_PAGES_TEST";
process.env[keyVariable] = bearer;

async function open(t: TestContext, maxLimit = 20) {
  const dir = await tempDir("merge-pages");
  const collections = ["notes", "logs"];
  const local = (collection: string) =>
    LocalIndex.open({ dir, collection, fields: FOLDER_FIELDS, embedder: new ScriptedEmbedder() });
  const notes = await local("notes");
  const logs = await local("logs");
  const indexes = [notes, logs];
  const server = await startServer({ indexes, keys, queryCaps: { maxLimit } });
  t.after(async () => {
    await server.close();
    await notes.close();
    await logs.close();
    await cleanup(dir);
  });
  const remote = (collection: string) => openClient({ url: server.url, keyVariable, collection });
  return { notes, logs, collections, indexes, remote };
}

it("pages unranked collections beyond the ranked pool over HTTP", async (t) => {
  const { notes, logs, collections, remote } = await open(t);
  const ids = Array.from({ length: 103 }, (_, i) => String(i));
  await notes.put(ids.map((id) => ({ id, markdown: "lantern" })));
  await logs.put({ id: "last", markdown: "lantern" });
  const index = await remote("notes");
  const seen: string[] = [];
  let cursor: string | undefined;
  for (const count of [20, 20, 20, 20, 20, 4]) {
    const page = await index.findCollections(collections, { cursor, limit: 20 });
    assert.equal(page.hits.length, count);
    for (const hit of page.hits) {
      seen.push(hit.id);
      assert.equal(hit.rank, seen.length);
    }
    cursor = page.nextCursor;
  }
  assert.equal(cursor, undefined);
  assert.equal(seen.pop(), "last");
  assert.deepEqual(seen.sort(), ids.sort());
});

it("pages ranked collections beyond the ranked pool, each document once", async (t) => {
  const { notes, logs, collections, remote } = await open(t, 50);
  const put = (index: LocalIndex, count: number) =>
    index.put(
      Array.from({ length: count }, (_, i) => ({
        id: `${index.collection}${i}`,
        markdown: `lantern ${"porch ".repeat(i % 9)}${i}`,
      })),
    );
  await put(notes, 230);
  await put(logs, 120);
  for (const indexes of [[notes, logs], await Promise.all(collections.map(remote))]) {
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await findAcross(indexes, { words: "lantern porch", limit: 50, cursor });
      for (const hit of page.hits) {
        seen.push(hit.id);
        assert.equal(hit.rank, seen.length);
      }
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(seen.length, 350);
    assert.equal(new Set(seen).size, 350);
  }
});

it("uses the server default limit when merging remote indexes", async (t) => {
  const { notes, logs, collections, remote } = await open(t, 2);
  await notes.put(["a", "b", "c"].map((id) => ({ id, markdown: "lantern" })));
  await logs.put({ id: "d", markdown: "lantern" });
  const indexes = await Promise.all(collections.map(remote));
  for (const words of [undefined, "lantern"]) {
    const first = await findAcross(indexes, { words });
    assert.equal(first.hits.length, 2);
    assert.equal(first.nextCursor, "2");
    const last = await findAcross(indexes, { words, cursor: first.nextCursor });
    assert.equal(last.nextCursor, undefined);
    assert.deepEqual([...first.hits, ...last.hits].map((h) => h.id).sort(), ["a", "b", "c", "d"]);
  }
});

it("holds tenant admission until siblings of a rejected search settle", async (t) => {
  const { notes, logs, indexes, collections } = await open(t);
  const tenant = await Tenant.open({ indexes, queryCaps: { maxConcurrentReads: 1 } });
  const index = tenant.served(notes);
  const release = Promise.withResolvers<void>();
  const rejected = Promise.withResolvers<void>();
  const find = notes.find.bind(notes);
  t.mock.method(notes, "find", async () => {
    await release.promise;
    return find({});
  });
  const fail = logs.find.bind(logs);
  t.mock.method(logs, "find", () => fail({ where: "unknown=field" }).finally(rejected.resolve));
  const pending = assert.rejects(tenant.findCollections(collections, {}), {
    code: "invalid_input",
  });
  await rejected.promise;
  await setImmediate();
  try {
    await assert.rejects(index.status(), {
      code: "quota_exceeded",
      details: { retryAfterMs: 100 },
    });
  } finally {
    release.resolve();
    await pending;
    await tenant.close();
  }
});
