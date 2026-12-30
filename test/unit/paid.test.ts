import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import type { SearchIndex } from "../../src/find.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, openProject, projectRoot, tempDir } from "../helpers/fixture.ts";

describe("a paid embedder embeds nothing for a query", () => {
  const roots: string[] = [];
  const open: SearchIndex[] = [];
  const embedder = new ScriptedEmbedder(768, { paid: true });
  const fresh = async (built: boolean) => {
    const root = await projectRoot();
    const dir = await tempDir("store");
    roots.push(root, dir);
    const index = await openProject({ root, dir, embedder });
    open.push(index);
    if (built) await index.index();
    return index;
  };
  const embeds = () => ({
    texts: mock.method(ScriptedEmbedder.prototype, "embedTexts"),
    images: mock.method(ScriptedEmbedder.prototype, "embedImages"),
  });
  const calls = (m: ReturnType<typeof embeds>) => [
    m.texts.mock.callCount(),
    m.images.mock.callCount(),
  ];
  const restore = (m: ReturnType<typeof embeds>) => {
    m.texts.mock.restore();
    m.images.mock.restore();
  };

  let built: SearchIndex;
  before(async () => {
    built = await fresh(true);
  });
  after(async () => {
    for (const ix of open) await ix.close();
    await cleanup(...roots);
  });

  it("on an unindexed folder find embeds nothing, refreshes nothing and reports not fresh", async () => {
    const index = await fresh(false);
    const m = embeds();
    try {
      const r = await index.find({ words: "red lantern" });
      assert.deepEqual(calls(m), [0, 0]);
      assert.equal(r.fresh, false);
      assert.deepEqual(r.hits, []);
      assert.equal((await index.store.sources(index.tree)).length, 0);
    } finally {
      restore(m);
    }
  });

  it("embeds nothing about the words and still ranks by full text", async () => {
    const m = embeds();
    try {
      const r = await built.find({ words: "red lantern", limit: 5 });
      assert.deepEqual(calls(m), [0, 0]);
      assert.equal(r.hits[0]?.id, "pick/lantern");
      assert.equal(r.fresh, false);
    } finally {
      restore(m);
    }
  });

  it("ranks first the document whose file bytes the query image equals, found by content hash", async () => {
    const m = embeds();
    try {
      const r = await built.find({
        like: { image: Buffer.from("stone bridge over a river at dawn") },
      });
      assert.deepEqual(calls(m), [0, 0]);
      assert.equal(r.hits[0]?.id, "pick/bridge");
    } finally {
      restore(m);
    }
  });

  it("refuses an image that is not indexed", async () => {
    const bytes = Buffer.from("never indexed bytes");
    await assert.rejects(
      built.find({ like: { image: bytes } }),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "invalid_input" &&
        e.details.reason === "not_indexed" &&
        e.details.sha256 === sha256Hex(bytes),
    );
  });

  it("a rebuild keeps the vector cache and embeds nothing twice", async () => {
    const stats = await built.index({ rebuild: true });
    assert.equal(stats.embeddedImages, 0);
    assert.equal(stats.embeddedTexts, 0);
    assert.ok(stats.written > 0);
  });

  it("pending counts the embeddings an index would make without calling the embedder", async () => {
    const index = await fresh(false);
    const m = embeds();
    try {
      const before = await index.pending();
      assert.deepEqual([before.images, before.texts], [5, 5]);
      assert.deepEqual(calls(m), [0, 0]);
      assert.equal((await index.store.sources(index.tree)).length, 0);
      const done = await built.pending();
      assert.deepEqual([done.images, done.texts], [0, 0]);
      const rebuild = await built.pending({ rebuild: true });
      assert.deepEqual([rebuild.images, rebuild.texts], [0, 0]);
    } finally {
      restore(m);
    }
  });
});
