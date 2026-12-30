import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { startOver } from "../../src/find.ts";
import { folderSource } from "../../src/folder.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { pendingWork, refreshTree } from "../../src/indexer.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source, SourceDocument } from "../../src/source.ts";
import type { Store, StoredRow } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const emb = new ScriptedEmbedder();

function source(origin: string, ids: string[], extra: Partial<SourceDocument> = {}): Source {
  const docs: SourceDocument[] = ids.map((id) => ({
    id,
    uri: `doc://${id}`,
    path: `${id}.txt`,
    version: "1",
    text: `text of ${id}`,
    ...extra,
  }));
  return {
    origin,
    list: async () => docs,
    load: async (d) => ({
      bytes: new TextEncoder().encode(d.id),
      views: [{ view: "", kind: "text", text: d.text ?? "" }],
    }),
  };
}

const sync = (store: Store, src: Source) =>
  refreshTree({ store, embedders: [emb], source: src, fields: {}, tree: "t" });
const rowsOf = async (store: Store): Promise<StoredRow[]> =>
  (
    await store.query({
      filter: [{ field: "tree", op: "=", value: "t" }],
      vectors: true,
      limit: 1000,
    })
  ).map((h) => h.row);

function suite(name: string, open: () => Promise<{ store: Store; close: () => Promise<void> }>) {
  describe(name, () => {
    it("never removes another origin's documents, and keeps provenance", async () => {
      const { store, close } = await open();
      try {
        await sync(store, source("a", ["x", "y"]));
        await sync(store, source("b", ["z"]));
        await sync(store, source("b", []));
        const sources = await store.sources("t");
        assert.deepEqual(sources.map((s) => [s.path, s.origin]).sort(), [
          ["x.txt", "a"],
          ["y.txt", "a"],
        ]);
        const rows = await rowsOf(store);
        assert.ok(rows.length >= 2);
        assert.ok(rows.every((r) => r.provenance?.origin === "a"));
      } finally {
        await close();
      }
    });

    it("refuses an id another origin holds and writes nothing", async () => {
      const { store, close } = await open();
      try {
        await sync(store, source("a", ["x"]));
        const before = await rowsOf(store);
        const clash = source("b", ["w", "x"]);
        for (const run of [
          () => sync(store, clash),
          () => pendingWork({ store, embedders: [emb], source: clash, fields: {}, tree: "t" }),
        ]) {
          await assert.rejects(run, (e: unknown) => {
            assert.ok(e instanceof GroveIndexError);
            assert.equal(e.code, "conflict");
            assert.deepEqual(e.details, { id: "x", origin: "a", by: "b" });
            return true;
          });
        }
        assert.deepEqual(await rowsOf(store), before);
        assert.equal((await store.sources("t")).length, 1);
      } finally {
        await close();
      }
    });

    it("keeps other origins through a rebuild of one", async () => {
      const { store, close } = await open();
      try {
        await sync(store, source("a", ["x"]));
        await sync(store, source("b", ["z"]));
        await startOver(store, [emb], "t", "b");
        assert.deepEqual(
          (await store.sources("t")).map((s) => [s.path, s.origin]),
          [["x.txt", "a"]],
        );
        const rows = await rowsOf(store);
        assert.ok(rows.length > 0);
        assert.ok(rows.every((r) => r.provenance?.origin === "a" && r.id === "x"));
        assert.ok(rows.every((r) => Object.keys(r.vectors ?? {}).length > 0));
      } finally {
        await close();
      }
    });

    it("removes orphan rows after an interrupted sync when rebuilding an empty listing", async () => {
      const { store, close } = await open();
      try {
        await sync(store, source("a", ["x"]));
        const before = await rowsOf(store);
        const write = store.putSources.bind(store);
        store.putSources = async () => {
          throw new Error("interrupted");
        };
        await assert.rejects(sync(store, source("b", ["z"])), /interrupted/);
        store.putSources = write;
        // A folder's save is one commit, so there it leaves no rows without a source.
        if (!(store instanceof LanceStore))
          assert.ok((await rowsOf(store)).some((r) => r.id === "z"));
        await startOver(store, [emb], "t", "b");
        await sync(store, source("b", []));
        assert.deepEqual(await rowsOf(store), before);
      } finally {
        await close();
      }
    });

    it("round-trips provenance and metadata", async () => {
      const { store, close } = await open();
      try {
        const provenance = {
          via: "web",
          sourceUri: "https://example.test/x",
          retrievedAt: "2026-01-01T00:00:00Z",
          client: { name: "c", version: "1" },
        };
        await sync(store, source("a", ["x"], { provenance, metadata: { n: 1, tags: ["p"] } }));
        const [row] = await rowsOf(store);
        assert.deepEqual(row?.provenance, { ...provenance, origin: "a" });
        assert.deepEqual(row?.metadata, { n: 1, tags: ["p"] });
      } finally {
        await close();
      }
    });
  });
}

suite("MemoryStore origins", async () => ({ store: new MemoryStore(), close: async () => {} }));
suite("LanceStore origins", async () => {
  const dir = await tempDir("lance");
  const store = await LanceStore.open(dir, { embedders: [emb], fields: {} });
  return {
    store,
    close: async () => {
      store.close();
      await cleanup(dir);
    },
  };
});

describe("folderSource", () => {
  it("has origin folder", async () => {
    const dir = await tempDir("folder");
    try {
      assert.equal(folderSource(dir).origin, "folder");
    } finally {
      await cleanup(dir);
    }
  });
});
