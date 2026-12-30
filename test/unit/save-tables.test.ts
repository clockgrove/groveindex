import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { connect, MergeInsertBuilder, type Table as LanceTable } from "@lancedb/lancedb";

import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Hit, Row } from "../../src/store.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

const note = (id: string, words = id) => ({ id, markdown: `${words} is a note about a lantern` });

async function opened(dir: string) {
  const embedder = new ScriptedEmbedder();
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  return { store, index: await LocalIndex.open({ dir, store, fields: {}, embedder }) };
}

const cached = async (dir: string) => {
  const db = await connect(dir);
  try {
    return await (await db.openTable("vectors")).countRows("starts_with(embedder, '/')");
  } finally {
    db.close();
  }
};

type Table = "documents" | "vectors";

test("a save writes its two tables at once, and a kill between them loses nothing and hides nothing from an erasure", {
  timeout: 240_000,
}, async (t) => {
  const root = await tempDir("save-tables");
  cleanupLast(t, root);
  const dir = join(root, "live");
  const { index, store } = await opened(dir);
  t.after(() => index.close());
  await index.put(note("first"));

  const { execute } = MergeInsertBuilder.prototype;
  let act: <T>(table: Table, write: () => Promise<T>) => Promise<T>;
  t.mock.method(
    MergeInsertBuilder.prototype,
    "execute",
    function (this: MergeInsertBuilder, ...args: Parameters<typeof execute>) {
      return act("documents", () => execute.apply(this, args));
    },
  );
  // New vectors are added, and not merged.
  const cache = (await store["table"]("vectors", "write"))!;
  const lance = Object.getPrototypeOf(cache) as LanceTable;
  const { add } = lance;
  t.mock.method(lance, "add", function (this: LanceTable, ...args: Parameters<typeof add>) {
    return act("vectors", () => add.apply(this, args));
  });
  /** Saves `id`, and copies the folder once `landed` is written and the other table is not. */
  const cut = async (id: string, landed: Table) => {
    const half = join(root, `without-${landed === "vectors" ? "documents" : "vectors"}`);
    const [first, begun] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    act = async (table, write) => {
      if (table !== landed) {
        begun.resolve();
        await first.promise;
        return write();
      }
      // The other write has begun too: neither waits for the other to end.
      await begun.promise;
      const result = await write();
      await cp(dir, half, { recursive: true });
      first.resolve();
      return result;
    };
    assert.deepEqual((await index.put(note(id))).writtenIds, [id]);
    act = (_, write) => write();
    return half;
  };

  for (const landed of ["vectors", "documents"] as const) {
    const half = await cut(`with-${landed}`, landed);
    // Those of the documents saved before, and this one's where they landed first.
    assert.equal(await cached(half), 2);
    const again = await opened(half);
    const ids = async () => (await again.index.list()).documents.map(({ id }) => id);
    assert.equal((await ids()).includes(`with-${landed}`), landed === "documents");
    // The save was not answered. The ledger has it, and the next program that saves finishes it.
    await again.index.put(note("after"));
    const ledger = (await again.store.ledger())!;
    await until(async () => !ledger.waiting().length);
    const held = await ids();
    assert.ok(held.includes(`with-${landed}`), `${held}`);
    // A removal leaves nothing of it in the cache, whichever table was written.
    await again.index.remove(held);
    await again.store.erase({ now: true });
    assert.equal(await cached(half), 0);
    await again.index.close();
  }

  // The documents hold their vectors: a cache that cannot be written fails no save, and is told
  // without a name or a word of the document. Damage fails the save.
  const warn = t.mock.method(console, "warn", () => {});
  let failure = Object.assign(new Error("No write of uncached."), { code: "GenericFailure" });
  act = async (table, write) => {
    if (table === "vectors") throw failure;
    return write();
  };
  assert.deepEqual((await index.put(note("uncached"))).writtenIds, ["uncached"]);
  const told = () => warn.mock.calls.map(({ arguments: [line] }) => line);
  assert.deepEqual(told(), ["vectors: could not write 1 cached vectors (GenericFailure)"]);
  failure = Object.assign(new Error("Not found: vectors.lance/data/a.lance"), { code: "" });
  await assert.rejects(index.put(note("damaged")), { code: "store_corrupt" });
  assert.equal(told().length, 1);

  // A vector that the save's own record of an erasure names is in the cache before the record is.
  const ledger = (await store.ledger())!;
  const [{ row }] = (await store.query({ vectors: true, limit: 1 })) as [Hit];
  const [vec] = Object.values((row as Row).vectors);
  const records: number[] = [];
  act = async (_, write) => {
    const result = await write();
    records.push(ledger.erasures().length);
    return result;
  };
  await store.batch(async () => {
    await store.cacheWithSave("/default/e@1", [{ sha256: "s", view: "", vec: vec! }]);
    await store.removePaths("default", [row.path]);
  });
  assert.deepEqual([records, ledger.erasures().length], [[0], 1]);
});
