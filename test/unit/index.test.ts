import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { Embedder } from "../../src/embedder.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { outliers, type SearchIndex } from "../../src/find.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, openProject, projectRoot, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";

describe("the search index", () => {
  let root: string;
  let dir: string;
  let embedder: CountingEmbedder;
  let index: SearchIndex;
  before(async () => {
    root = await projectRoot();
    dir = await tempDir("store");
    embedder = new CountingEmbedder();
    index = await openProject({ root, dir, embedder });
  });
  after(async () => {
    await index.close();
    await cleanup(root, dir);
  });

  const invalid = (e: unknown) => e instanceof GroveIndexError && e.code === "invalid_input";

  it("finds by words with text and fields, and indexes every document", async () => {
    await index.index();
    const r = await index.find({ words: "red lantern", limit: 5 });
    assert.equal(r.hits[0]?.id, "pick/lantern");
    assert.equal(r.hits[0]?.uri, "doc://pick/lantern");
    assert.equal(r.hits[0]?.rank, 1);
    assert.equal(r.hits[0]?.text, "A red lantern by the door.");
    assert.equal(r.hits[0]?.fields.title, "Porch lantern");
    assert.equal(r.hits[0]?.fields.kind, "photo");
    assert.equal("subject" in (r.hits[0]?.fields ?? {}), false);
    assert.equal(r.fresh, true);
    assert.equal(r.builtFrom?.head, "head-1");
    assert.equal((await index.find({ limit: 20 })).hits.length, 5);
  });

  it("ranks by the image vector for like, by id and by image bytes", async () => {
    const byId = await index.find({ like: { id: "reference/crystal" }, limit: 3 });
    assert.equal(byId.hits[0]?.id, "reference/crystal");
    const byUri = await index.find({ like: { uri: "doc://reference/crystal" }, limit: 3 });
    assert.equal(byUri.hits[0]?.id, "reference/crystal");
    const byImage = await index.find({
      like: { image: Buffer.from("stone bridge over a river") },
      limit: 3,
    });
    assert.equal(byImage.hits[0]?.id, "pick/bridge");
    const rankOf = (r: { hits: { id: string }[] }) =>
      r.hits.findIndex((h) => h.id === "pick/bridge");
    const wordsOnly = await index.find({ words: "lantern", limit: 5 });
    const both = await index.find({
      words: "lantern",
      like: { image: Buffer.from("stone bridge") },
      limit: 5,
    });
    // Each input counts the same: the words' best and the example's best both reach the top three.
    const top3 = both.hits.slice(0, 3).map((h) => h.id);
    assert.deepEqual(top3, ["candidate/lamp", "pick/bridge", "pick/lantern"]);
    assert.ok(rankOf(both) < rankOf(wordsOnly), "the image list lifts the bridge");
    await assert.rejects(index.find({ like: { id: "none" }, limit: 3 }), invalid);
  });

  it("filters with where and an in term; an unknown field is invalid_input", async () => {
    const tiles = await index.find({ where: ["kind=tile"], limit: 10 });
    assert.deepEqual(tiles.hits.map((h) => h.id).sort(), ["pick/bridge", "reference/crystal"]);
    const some = await index.find({
      filter: [{ field: "source", op: "in", value: ["pick", "candidate"] }],
      limit: 10,
    });
    assert.deepEqual(
      new Set(some.hits.map((h) => h.fields.source)),
      new Set(["pick", "candidate"]),
    );
    await assert.rejects(index.find({ where: ["colour=red"], limit: 3 }), invalid);
  });

  it("refuses an index another embedder built until it is rebuilt", async () => {
    const inner = new ScriptedEmbedder();
    const other: Embedder = {
      id: "other",
      revision: "1",
      dimension: inner.dimension,
      embedImages: (images) => inner.embedImages(images),
      embedTexts: (texts) => inner.embedTexts(texts),
    };
    const changed = await openProject({ root, dir, embedder: other });
    try {
      const refused = (e: unknown) =>
        e instanceof GroveIndexError &&
        e.code === "embedder_changed" &&
        e.hint === "Rebuild the index: `gidx index --rebuild`, or index({ rebuild: true }).";
      await assert.rejects(changed.find({ words: "lantern" }, { also: [index] }), refused);
      await assert.rejects(changed.pending(), refused);
      await assert.rejects(changed.index(), refused);
      await changed.index({ rebuild: true });
      assert.equal((await changed.status()).recordedEmbedder?.id, "other");
      assert.equal((await changed.find({ words: "red lantern" })).hits[0]?.id, "pick/lantern");
    } finally {
      await changed.close();
    }
    // Back under the first embedder for the tests below.
    await index.index({ rebuild: true });
  });

  it("a lone find refuses another embedder on a store without per-revision tables", async () => {
    const store = new MemoryStore();
    const built = await openProject({ root, dir, embedder, store });
    await built.index();
    await built.close();
    const inner = new ScriptedEmbedder();
    const other: Embedder = {
      id: "scripted",
      revision: "2",
      dimension: inner.dimension,
      embedImages: (images) => inner.embedImages(images),
      embedTexts: (texts) => inner.embedTexts(texts),
    };
    const changed = await openProject({ root, dir, embedder: other, store });
    try {
      await assert.rejects(
        changed.find({ words: "lantern" }),
        (e: unknown) => e instanceof GroveIndexError && e.code === "embedder_changed",
      );
    } finally {
      await changed.close();
    }
  });

  it("a rebuild with a source that lists fewer documents leaves only those", async () => {
    const fewer = await openProject({ root, dir, include: (s) => s !== "candidate" });
    try {
      await fewer.index({ rebuild: true });
      const r = await fewer.find({ limit: 20 });
      assert.equal(r.hits.length, 4);
      assert.ok(!r.hits.some((h) => h.fields.source === "candidate"));
    } finally {
      await fewer.close();
    }
    await index.index({ rebuild: true });
  });

  it("a rebuild with a local embedder re-embeds everything", async () => {
    await index.index();
    embedder.reset();
    const stats = await index.index({ rebuild: true });
    assert.equal(stats.written, 5);
    assert.equal(stats.embeddedImages, 5);
    assert.equal(embedder.images, 5);
  });

  it("reports status for the scripted embedder", async () => {
    const s = await index.status();
    assert.deepEqual(s.embedder, { id: "scripted", revision: "1" });
    assert.equal(s.recordedEmbedder?.id, "scripted");
    assert.equal(s.files, 5);
    assert.equal(s.builtFrom?.head, "head-1");
    assert.equal(s.fresh, true);
  });

  it("outliers ranks a set by stored vectors and skips an unindexed id", async () => {
    embedder.reset();
    const ids = [
      "pick/lantern",
      "pick/bridge",
      "reference/crystal",
      "folder/forest",
      "not/indexed",
    ];
    const r = await index.outliers(ids);
    assert.equal(r.members, 4);
    assert.deepEqual(r.ranking.map((m) => m.id).sort(), ids.slice(0, 4).sort());
    assert.deepEqual(await outliers([index], ids), r);
    assert.deepEqual([embedder.images, embedder.texts], [0, 0]);
  });
});
