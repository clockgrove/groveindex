import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MergeInsertBuilder, Query, type Table } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import { Ledger } from "../../src/ledger.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { versionRead } from "../../src/table-reads.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

/** The most that one small save may ask of the folder. A change may lower these, never raise them. */
const MOST = { queries: 5, commits: 2, transactions: 2 };

test("one small save reads the index and writes the ledger no more often than it must", async (t) => {
  const dir = await tempDir("save-work");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const index = await LocalIndex.open({ dir, store, fields: {}, embedder });
  t.after(() => index.close());
  await index.put({ id: "a", markdown: "A lantern." });
  await store.idle();

  const toArray = t.mock.method(Query.prototype, "toArray");
  const execute = t.mock.method(MergeInsertBuilder.prototype, "execute");
  const ledger = Ledger.prototype as unknown as {
    all(sql: string): unknown[];
    write: Ledger["write"];
  };
  const write = ledger.write;
  let depth = 0;
  let transactions = 0;
  // One that changes nothing is not synced, so it is not counted.
  t.mock.method(ledger, "write", function (this: typeof ledger, work: () => never) {
    const changes = () => JSON.stringify(this.all("SELECT total_changes()"));
    const before = changes();
    depth++;
    try {
      return write.call(this as unknown as Ledger, work);
    } finally {
      if (--depth === 0 && changes() !== before) transactions++;
    }
  });
  await index.put({ id: "b", markdown: "Another lantern." });
  await store.idle();
  const did = {
    queries: toArray.mock.callCount(),
    commits: execute.mock.callCount(),
    transactions,
  };
  for (const [name, most] of Object.entries(MOST)) {
    const n = did[name as keyof typeof MOST];
    assert.ok(n > 0 && n <= most, `${n} ${name}, and at most ${most} are allowed`);
  }
});

test("what a program has read of a document is read again once another program has saved it", async (t) => {
  const dir = await tempDir("save-work");
  cleanupLast(t, dir);
  const open = async () => {
    const embedder = new ScriptedEmbedder();
    const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
    const index = await LocalIndex.open({ dir, store, fields: {}, embedder });
    t.after(() => index.close());
    return { store, index };
  };
  const [one, other] = [await open(), await open()];
  const versions = async () => {
    const held = await one.store.heldDocuments("default", ["a", "b"]);
    return [...held].map(([id, { seq }]) => [id, seq]);
  };
  await one.index.put({ id: "a", markdown: "A lantern." });
  const before = await versions();
  const query = t.mock.method(Query.prototype, "toArray");
  assert.deepEqual(await versions(), before);
  assert.equal(query.mock.callCount(), 0);

  // What one caller changes of its answer, the next one does not see.
  const { store } = one;
  const [records, format] = [await store.embedders(), await store.format()];
  const { source } = (await store.heldDocuments("default", ["a"])).get("a")!;
  const were = structuredClone({ records, format, source });
  Object.assign(source, { meta: "changed" });
  Object.assign(records[0]!, { id: "changed" });
  records.push(records[0]!);
  Object.assign(format!, { formatVersion: 0 });
  assert.deepEqual(
    {
      records: await store.embedders(),
      format: await store.format(),
      source: (await store.heldDocuments("default", ["a"])).get("a")!.source,
    },
    were,
  );
  await other.index.put([
    { id: "a", markdown: "A brighter lantern." },
    { id: "b", markdown: "Another lantern." },
  ]);
  const after = await versions();
  assert.deepEqual(after.map(([id]) => id).sort(), ["a", "b"]);
  assert.notDeepEqual(
    after.find(([id]) => id === "a"),
    before[0],
  );
  await other.index.remove(["b"]);
  assert.deepEqual(
    (await versions()).map(([id]) => id),
    ["a"],
  );
});

test("a read counts for the version its table sees, and for one that was made again never", async (t) => {
  const folder = await tempDir("save-work");
  cleanupLast(t, folder);
  const at = (version: number) => ({ version: async () => version }) as Table;
  assert.equal(await versionRead(at(3), folder), undefined, "a table without a version");
  const make = async () => {
    await rm(join(folder, "_versions"), { recursive: true, force: true });
    await mkdir(join(folder, "_versions"));
    await writeFile(join(folder, "_versions", `${2n ** 64n - 1n - 3n}.manifest`), "x");
  };
  await make();
  assert.equal(await versionRead(at(2), folder), undefined, "a table that is behind its folder");
  const first = await versionRead(at(3), folder);
  assert.ok(first);
  assert.equal(await versionRead(at(3), folder), first);
  await writeFile(join(folder, "beside"), "takes the freed place on the disk");
  await make();
  assert.notEqual(await versionRead(at(3), folder), first);
});
