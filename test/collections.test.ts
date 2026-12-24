import assert from "node:assert/strict";
import { mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { listCollections } from "../src/collections.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LanceStore } from "../src/lance-store.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { openStore, type StoreSpec } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Row, SourceRow, Store } from "../src/store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const embedder = new ScriptedEmbedder(8);

const row = (tree: string, path: string): Row => ({
  key: `${tree}/${path}`,
  tree,
  id: path,
  uri: `x://${path}`,
  path,
  sha256: path,
  view: "",
  viewKind: "text",
  text: path,
  fields: {},
  vectors: {},
});
const source = (tree: string, path: string): SourceRow => ({
  tree,
  path,
  origin: "push",
  version: "1",
  sha256: path,
  meta: path,
});

async function fill(store: Store, trees: Record<string, number>) {
  await store.recordEmbedders([
    { id: embedder.id, revision: embedder.revision, dimension: embedder.dimension },
  ]);
  for (const [tree, count] of Object.entries(trees)) {
    const paths = Array.from({ length: count }, (_, i) => `d${i}.md`);
    await store.upsert(paths.map((p) => row(tree, p)));
    await store.putSources(paths.map((p) => source(tree, p)));
    await store.recordBuiltFrom(tree, { head: `head-${tree}`, at: "2026-01-01T00:00:00Z" });
  }
}

const code = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => (e instanceof GroveIndexError ? e.code : String(e)),
  );

describe("listCollections", () => {
  let dir: string;
  let parent: string;
  before(async () => {
    parent = await tempDir("collections");
    dir = join(parent, "store");
  });
  after(() => cleanup(parent));

  it("lists three collections of a file:// store, sorted, with what the index records", async () => {
    const uri = pathToFileURL(dir).href;
    const store = (await openStore({ uri }, { embedder, fields: {} })) as LanceStore;
    await fill(store, { zeta: 3, alpha: 1, mid: 2 });
    store.close();
    const spaces = [{ id: "scripted", revision: "1", dimension: 8 }];
    const built = (tree: string) => ({ head: `head-${tree}`, at: "2026-01-01T00:00:00Z" });
    const expected = [
      { name: "alpha", spaces, documents: 1, builtFrom: built("alpha") },
      { name: "mid", spaces, documents: 2, builtFrom: built("mid") },
      { name: "zeta", spaces, documents: 3, builtFrom: built("zeta") },
    ];
    assert.deepEqual(await listCollections({ uri }), expected);
    assert.deepEqual(await listCollections({ dir }), expected);
  });

  it("counts each collection in one table layout when the store holds two", async () => {
    const two = join(parent, "two-layouts");
    const folder = (await openStore(
      { dir: two },
      { embedder, fields: FOLDER_FIELDS },
    )) as LanceStore;
    await fill(folder, { notes: 2 });
    await new Promise((r) => setTimeout(r, 20));
    const other = Object.assign(new ScriptedEmbedder(), { revision: "2" });
    const plain = (await openStore({ dir: two }, { embedder: other, fields: {} })) as LanceStore;
    await fill(plain, { notes: 1 });
    try {
      const counts = (records: { name: string; documents: number }[]) =>
        records.map((r) => [r.name, r.documents]);
      // An index counts in its own layout, as its status() does.
      assert.deepEqual(counts(await folder.collections()), [["notes", 2]]);
      assert.deepEqual((await folder.sources("notes")).length, 2);
      assert.deepEqual(counts(await plain.collections()), [["notes", 1]]);
      assert.deepEqual((await plain.sources("notes")).length, 1);
      // A listing from the spec takes the layout written last.
      assert.deepEqual(counts(await listCollections({ dir: two })), [["notes", 1]]);
    } finally {
      folder.close();
      plain.close();
    }
  });

  it("lists nothing for an empty folder, and for a missing one without creating it", async () => {
    const empty = join(parent, "empty");
    await mkdir(empty);
    assert.deepEqual(await listCollections({ dir: empty }), []);
    const missing = join(parent, "missing");
    assert.deepEqual(await listCollections({ uri: pathToFileURL(missing).href }), []);
    await assert.rejects(stat(missing));
  });

  it("refuses a store it cannot open with the code openStore gives", async () => {
    const unset = { accessKeyId: "COLLECTIONS_TEST_UNSET" };
    const specs: [StoreSpec, string][] = [
      [{ uri: "gs://bucket/x" }, "store_settings_invalid"],
      [{ uri: "s3://bucket/x", credentialsEnv: unset, env: {} }, "credential_missing"],
    ];
    for (const [spec, expected] of specs) {
      const opened = await code(openStore(spec, { embedder, fields: {} }));
      assert.equal(opened, expected);
      assert.equal(await code(listCollections(spec)), opened);
    }
  });

  it("lists a memory store from its rows, sources and built-from", async () => {
    assert.deepEqual(await listCollections({ memory: true }), []);
    const store = new MemoryStore();
    assert.deepEqual(await store.collections(), []);
    await fill(store, { b: 2, a: 1 });
    await store.upsert([row("rows-only", "x.md")]);
    assert.deepEqual(await store.collections(), [
      { name: "a", documents: 1, builtFrom: { head: "head-a", at: "2026-01-01T00:00:00Z" } },
      { name: "b", documents: 2, builtFrom: { head: "head-b", at: "2026-01-01T00:00:00Z" } },
      { name: "rows-only", documents: 0, builtFrom: null },
    ]);
    assert.equal((await listCollections(store)).length, 3);
  });
});
