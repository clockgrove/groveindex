import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { connect } from "@lancedb/lancedb";
import { patchIndexed } from "../src/edits.ts";
import { builtTableName, LanceStore, rowsTableName, sourcesTableName } from "../src/lance-store.ts";
import { s3Root } from "../src/lease.ts";
import type { Fields, Row } from "../src/store.ts";
import { stealLease } from "./helpers/steal-lease.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";

async function setup(t: TestContext, initial: Fields = {}) {
  const { bucket, endpoint, region, credentials, puts } = await startConditionalS3(t);
  const storageOptions = {
    endpoint,
    region,
    allow_http: "true",
    aws_access_key_id: credentials.accessKeyId,
    aws_secret_access_key: credentials.secretAccessKey,
  };
  const uri = `s3://${bucket}/index`;
  const { client, target } = s3Root(uri, storageOptions);
  t.after(() => client.destroy());
  const embedders = [{ id: "local", revision: "1", dimension: 3 }];
  const name = builtTableName(embedders);
  async function open(fields = initial) {
    const store = await LanceStore.open(uri, {
      remote: true,
      storageOptions,
      embedders,
      fields,
    });
    t.after(() => store.close());
    return store;
  }
  const writer = await open();
  await writer.batch(async () => {
    await writer.recordBuiltFrom("tree", { head: "original", at: "then" });
    await writer.recordEmbedders(embedders);
  });
  const db = await connect(uri, { readConsistencyInterval: 0, storageOptions });
  const built = await db.openTable(name);
  const ledger = await db.openTable("embedders");
  t.after(() => {
    built.close();
    ledger.close();
    db.close();
  });
  return {
    open,
    db,
    writer,
    name,
    embedders,
    puts,
    /** Gives the lease away once this table has a new version. */
    steal: (name: string) =>
      stealLease(t, { puts, client, lease: target("_groveindex/lease.json") }, name),
    versions: () => Promise.all([built.version(), ledger.version()]),
    checkpoint: async () => {
      const { Body } = await client.send(
        new GetObjectCommand(target("_groveindex/checkpoint.json")),
      );
      return JSON.parse(await Body!.transformToString());
    },
    invalidate: (epoch: number) =>
      client.send(
        new PutObjectCommand({
          ...target("_groveindex/lease.json"),
          Body: JSON.stringify({ holder: randomUUID(), epoch, expiresAt: 0 }),
        }),
      ),
  };
}

test("a failed remote renewal leaves both versions intact and reads still refresh", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.versions();
  assert.equal((await f.writer.builtFrom("tree"))?.head, "original");
  await f.invalidate(2);
  await assert.rejects(f.writer.reset({ keepVectors: true }), { code: "store_locked" });
  assert.deepEqual(await f.versions(), before);
  assert.equal((await f.checkpoint()).pending, undefined);
  const next = await f.open();
  await next.recordBuiltFrom("tree", { head: "fresh", at: "now" });
  assert.equal((await f.writer.builtFrom("tree"))?.head, "fresh");
  assert.deepEqual(await next.embedders(), f.embedders);
});

test("a writer that loses the lease after saving a batch does not say it did nothing", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const slot = await f.writer.writerSlot();
  await f.writer.recordBuiltFrom("tree", { head: "saved", at: "now" });
  await f.invalidate(9);
  const second = f.writer.reset({ keepVectors: true });
  await assert.rejects(second, { code: "unavailable", hint: /Part of the write may be saved/ });
  await slot.release();
  // The next writer's turn starts with nothing saved, so a refusal is safe to send again.
  const next = await f.writer.writerSlot();
  await f.invalidate(10);
  await f.writer.recordBuiltFrom("tree", { head: "again", at: "now" });
  await next.release();
  const third = await f.writer.writerSlot();
  await f.invalidate(11);
  await assert.rejects(f.writer.reset({ keepVectors: true }), { code: "store_locked" });
  await third.release();
});

test("a new remote writer completes the interrupted reset before staging more work", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.versions();
  await f.writer.releaseLease();
  const next = await f.open();
  await assert.rejects(
    next.batch(async () => {
      await next.reset({ keepVectors: true });
      f.steal(f.name);
    }),
    { code: "unavailable" },
  );
  const partial = await f.checkpoint();
  assert.deepEqual(partial.pending.tables, ["removals", f.name, "embedders"]);
  assert.equal(partial.pending.next, 0);
  assert.deepEqual(await f.versions(), [before[0] + 1, before[1]]);
  const successor = await f.open();
  await successor.batch(async () => {
    assert.equal(await successor.builtFrom("tree"), undefined);
    assert.deepEqual(await successor.embedders(), []);
  });
  const repaired = await f.checkpoint();
  assert.equal(repaired.pending, undefined);
  assert.equal(repaired.versions[f.name].epoch, 4);
  assert.equal(repaired.versions.embedders.epoch, 4);
  assert.equal(repaired.versions[f.name].batchId, repaired.versions.embedders.batchId);
  // The table that was ahead of its record went back, and was then reset again.
  assert.deepEqual(await f.versions(), [before[0] + 3, before[1] + 1]);
  await successor.releaseLease();
  await f.writer.recordEmbedders(f.embedders);
  assert.deepEqual(await successor.embedders(), f.embedders);
});

test("a remote batch cannot reacquire an expired lease to publish staged work", {
  timeout: 30_000,
}, async (t) => {
  const f = await setup(t);
  const before = await f.checkpoint();
  const versions = await f.versions();
  await assert.rejects(
    f.writer.batch(async () => {
      await f.writer.reset({ keepVectors: true });
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
    }),
    { code: "store_locked" },
  );
  t.mock.timers.reset();
  assert.deepEqual(await f.checkpoint(), before);
  assert.deepEqual(await f.versions(), versions);
});

function row(path: string): Row {
  return {
    tree: "tree",
    path,
    id: path,
    key: path,
    uri: path,
    sha256: path,
    view: "",
    viewKind: "text",
    text: "content",
    fields: {},
    vectors: {},
  };
}

test("remote writes and deletes accept reordered field declarations", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t, { label: "string", rank: "number" });
  await f.writer.upsert([{ ...row("old"), fields: { label: "before", rank: 1 } }]);
  await f.writer.releaseLease();
  const next = await f.open({ rank: "number", label: "string" });
  const fields = { rank: 2, label: "after" };
  await next.batch(async () => {
    await next.removePaths("tree", ["old"]);
    await next.upsert([{ ...row("new"), fields }]);
  });
  assert.deepEqual(
    (await next.query({ limit: 2 })).map(({ row }) => [row.path, row.fields]),
    [["new", fields]],
  );
});

test("the next writer finishes an interrupted change of the declared fields", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t, { label: "string" });
  await f.writer.upsert([{ ...row("old"), fields: { label: "before" } }]);
  await f.writer.releaseLease();
  const more: Fields = { label: "string", rank: "number", tags: "strings" };
  const next = await f.open(more);
  await assert.rejects(
    next.batch(async () => {
      await next.upsert([{ ...row("new"), fields: { rank: 2, tags: ["a"] } }]);
      f.steal(rowsTableName(f.embedders));
    }),
    { code: "unavailable" },
  );
  assert.equal((await f.checkpoint()).pending.steps[0].kind, "fields");
  // The next writer declares fewer fields, and still finishes the write as it was sent.
  const successor = await f.open({ label: "string" });
  await successor.upsert([{ ...row("last"), fields: { label: "after" } }]);
  await successor.releaseLease();
  const found = async (store: LanceStore) =>
    (await store.query({ limit: 9 })).map(({ row }) => [row.path, row.fields]);
  assert.deepEqual(await found(await f.open(more)), [
    ["last", { label: "after" }],
    ["new", { rank: 2, tags: ["a"] }],
    ["old", { label: "before" }],
  ]);
  assert.equal((await found(next)).length, 3);
});

for (const table of ["sources", "rows"])
  test(`the next writer finishes a patch that was cut off after its ${table} changed`, {
    timeout: 120_000,
  }, async (t) => {
    const fields: Fields = { state: "string", rank: "number", tags: "strings" };
    const f = await setup(t, fields);
    const paths = Array.from({ length: 1000 }, (_, i) => `note-${i}`);
    const sourceOf = (path: string) => ({
      ...{ tree: "tree", path, origin: "push", version: "1", sha256: path, meta: "old" },
    });
    await f.writer.batch(async () => {
      await f.writer.upsert(
        paths.map((path) => ({
          ...row(path),
          fields: { state: "draft", rank: 1 },
          vectors: { local: Float32Array.of(1, 0, 0) },
        })),
      );
      await f.writer.putSources(paths.map(sourceOf));
    });
    // Now the keys have an index, so a patch leaves the rows where they are.
    await f.writer.optimize();
    await f.writer.remove(["note-3"]);
    const name = rowsTableName(f.embedders);
    const shape = async () => {
      const rows = await f.db.openTable(name);
      try {
        const waiting: Record<string, number | undefined> = {};
        for (const index of await rows.listIndices())
          waiting[index.columns[0]!] = (await rows.indexStats(index.name))?.numUnindexedRows;
        const { fragmentStats, numDeletedRows } = await rows.stats();
        return { waiting, files: fragmentStats.numFragments, numDeletedRows };
      } finally {
        rows.close();
      }
    };
    const before = await shape();
    await f.writer.releaseLease();
    const changed = ["note-1", "note-2", "note-999"];
    const next = await f.open();
    await assert.rejects(
      next.batch(async () => {
        await patchIndexed(
          next,
          "tree",
          [...changed, "note-3"].map(sourceOf),
          { state: "live", tags: ["a", "b"] },
          fields,
        );
        f.steal(table === "rows" ? name : sourcesTableName(f.embedders));
      }),
      { code: "unavailable" },
    );
    const { pending } = await f.checkpoint();
    assert.deepEqual(
      pending.steps.map((s: { kind: string }) => s.kind),
      ["merge", "update"],
    );
    const successor = await f.open();
    await successor.recordBuiltFrom("tree", { head: "later", at: "now" });
    const found = await successor.query({ limit: 2000, vectors: true });
    assert.equal(found.length, 999);
    for (const { row } of found) {
      const live = changed.includes(row.path);
      const expected = live
        ? { state: "live", rank: 1, tags: ["a", "b"] }
        : { state: "draft", rank: 1 };
      assert.deepEqual([row.fields, [...row.vectors!.local!]], [expected, [1, 0, 0]]);
    }
    assert.deepEqual(await shape(), before, "no row moved, and every index still covers it");
  });

test("a bucket gets its text index at once, and the others and later rows as they gather", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t);
  const write = async (from: number, to: number) => {
    const paths = Array.from({ length: to - from }, (_, i) => `note-${from + i}`);
    await f.writer.upsert(paths.map((path) => ({ ...row(path), text: `word${path}` })));
    await f.writer.optimize();
  };
  const covered = async () => {
    const table = await f.db.openTable(rowsTableName(f.embedders));
    try {
      const found: Record<string, number | undefined> = {};
      for (const { name, columns } of await table.listIndices())
        found[columns[0]!] = (await table.indexStats(name))?.numIndexedRows;
      return found;
    } finally {
      table.close();
    }
  };
  const finds = async (n: number | string) =>
    (await f.writer.query({ text: `wordnote-${n}`, limit: 1 }))[0]?.row.path === `note-${n}`;
  await f.writer.upsert([{ ...row("note-early"), text: "wordnote-early" }]);
  assert.ok(await finds("early"), "found though its index is yet to be built");
  await f.writer.remove([row("note-early").key]);
  await write(0, 1);
  assert.deepEqual(await covered(), { _searchText: 1 });
  await write(1, 1000);
  assert.ok(await finds(999), "found before an index covers it");
  const scalar = ["tree", "key", "id", "uri", "path", "sha256", "viewKind"];
  assert.deepEqual(Object.keys(await covered()).sort(), ["_searchText", ...scalar].sort());
  await write(1000, 2100);
  assert.deepEqual(
    await covered(),
    Object.fromEntries(["_searchText", ...scalar].map((column) => [column, 2100])),
  );
  assert.ok(await finds(2099));
});

test("a remote reset renews while staging pages across a lease duration", {
  timeout: 60_000,
}, async (t) => {
  const f = await setup(t);
  await f.writer.upsert(Array.from({ length: 1024 }, (_, i) => row(String(i))));
  const remove = f.writer.removePaths.bind(f.writer);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.method(f.writer, "removePaths", async (tree: string, paths: string[]) => {
    t.mock.timers.tick(17_000);
    await remove(tree, paths);
  });
  await f.writer.resetOrigin("tree", "owner", { keepVectors: true });
  assert.deepEqual(await f.writer.query({ limit: 1 }), []);
  assert.equal(await f.writer.builtFrom("tree"), undefined);
  assert.equal((await f.checkpoint()).epoch, 1);
});

test("takeover replays a single document larger than the checkpoint", {
  timeout: 90_000,
}, async (t) => {
  const f = await setup(t);
  await f.writer.releaseLease();
  const next = await f.open();
  const value = "\\".repeat(17 * 1024 * 1024);
  await assert.rejects(
    next.batch(async () => {
      await next.upsert([{ ...row("large"), metadata: { value } }]);
      f.steal(rowsTableName(f.embedders));
    }),
    { code: "unavailable" },
  );
  const partial = await f.checkpoint();
  assert.equal(partial.pending.next, 0);
  assert.equal(partial.pending.steps[1].chunks.length, 5);
  const successor = await f.open();
  await successor.batch(async () => {
    const hits = await successor.query({ limit: 2 });
    assert.equal(hits.length, 1);
    assert.ok(hits[0]?.row.metadata?.value === value);
  });
  assert.equal((await f.checkpoint()).pending, undefined);
});
