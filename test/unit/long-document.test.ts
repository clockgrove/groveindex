import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { wrapMarkdown } from "../../src/canonical.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import * as finding from "../../src/find.ts";
import { poolFor } from "../../src/find.ts";
import { LocalIndex } from "../../src/local.ts";
import type { Store } from "../../src/store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { rerankerOf } from "../../src/rerank.ts";

const SECTIONS = 300;
const SHORT = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

type Read = { limit: number; kind: "vector" | "text"; rows: number };

async function open() {
  const dir = await tempDir("long-document");
  dirs.push(dir);
  const reads: Read[] = [];
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
  });
  const store = (index as unknown as { store: Store }).store;
  const query = store.query.bind(store);
  store.query = async (q) => {
    const hits = await query(q);
    const kind = q.vector ? "vector" : q.text ? "text" : undefined;
    if (kind) reads.push({ limit: q.limit, kind, rows: hits.length });
    return hits;
  };
  const topScore = store.topScore!.bind(store);
  store.topScore = async (text, filter) => {
    reads.push({ limit: 1, kind: "text", rows: 1 });
    return topScore(text, filter);
  };
  locals.push(index);
  return { index, reads };
}

async function putPictured(index: LocalIndex, id: string, texts: string[], captions: string[]) {
  const names = captions.map((_, i) => `p${i}.png`);
  const markdown = texts.map((t, i) => `${t}\n\n![${names[i]}](${names[i]})`).join("\n\n");
  const bytes = captions.map((c) => Buffer.from(c));
  const document = {
    ...wrapMarkdown(markdown),
    assets: names.map((name, i) => ({
      id: `a${i}`,
      name,
      mediaType: "image/png",
      sha256: createHash("sha256")
        .update(bytes[i] as Buffer)
        .digest("hex"),
    })),
  };
  const assetBytes = Object.fromEntries(bytes.map((b, i) => [`a${i}`, b.toString("base64")]));
  await index.put({ id, document, assetBytes });
}

async function putShort(index: LocalIndex, ids: string[]) {
  for (const id of ids) {
    await putPictured(
      index,
      id,
      [`A lantern in note ${id} by the harbour keeper.`],
      [id === "s1" ? "lantern part s1" : `lantern ${id}`],
    );
  }
}

async function putLong(index: LocalIndex) {
  const texts = Array.from({ length: SECTIONS }, (_, i) => `## Lantern ${i}`);
  const captions = texts.map((_, i) => `lantern part ${i}`);
  await putPictured(index, "long", texts, captions);
}

const idsOf = (r: { hits: { id: string }[] }) => r.hits.map((x) => x.id);
const ALL = ["long", ...SHORT].sort();

describe("a search where one document has hundreds of passages", () => {
  let index: LocalIndex;
  let reads: Read[];
  before(async () => {
    ({ index, reads } = await open());
    await putLong(index);
    await putShort(index, SHORT);
  });

  it("holds hundreds of text and picture views in the long document", async () => {
    const r = await index.find({ words: "lantern", limit: 10 });
    assert.equal(r.hits.length, 9);
    const text = reads.filter((x) => x.kind === "text");
    const vector = reads.filter((x) => x.kind === "vector");
    assert.ok(Math.max(...text.map((x) => x.rows)) >= SECTIONS, "text views");
    assert.ok(vector.filter((x) => x.rows >= SECTIONS).length >= 2, "text and picture views");
  });

  for (const mode of [undefined, "keyword", "vector"] as const) {
    it(`returns all nine documents in ${mode ?? "hybrid"} mode`, async () => {
      const r = await index.find({ words: "lantern", limit: 10, ...(mode ? { mode } : {}) });
      assert.deepEqual(idsOf(r).sort(), ALL);
    });
  }

  it("returns all nine documents for an example", async () => {
    reads.length = 0;
    const r = await index.find({ like: { id: "s1" }, limit: 10 });
    assert.deepEqual(idsOf(r).sort(), ALL);
    assert.ok(reads.some((x) => x.kind === "vector" && x.rows > poolFor(10)));
  });

  it("reads a ranking again with a larger limit, within the bound, until matches run out", async () => {
    reads.length = 0;
    await index.find({ words: "lantern", limit: 10 });
    for (const kind of ["text", "vector"] as const) {
      // The word's own best score is one more text read, of one row.
      const own = reads.filter((x) => x.kind === kind && x.limit > 1);
      assert.equal(
        reads.filter((x) => x.kind === kind && x.limit === 1).length,
        kind === "text" ? 1 : 0,
      );
      const limits = [...new Set(own.map((x) => x.limit))].sort((x, y) => x - y);
      assert.ok(limits.length > 1, `${kind} read again`);
      assert.equal(limits[0], poolFor(10));
      assert.ok(Math.max(...limits) <= finding.MAX_POOL);
      const deepest = Math.max(...limits);
      for (const read of own) {
        if (read.limit === deepest)
          assert.ok(read.rows < read.limit, `${kind} has no more matches`);
        else assert.equal(read.rows, read.limit, `${kind} read again only while it was full`);
      }
    }
  });

  for (const mode of [undefined, "keyword"] as const) {
    it(`pages through every document in ${mode ?? "hybrid"} mode`, async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await index.find({
          words: "lantern",
          limit: 2,
          ...(mode ? { mode } : {}),
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...idsOf(r));
        cursor = r.nextCursor;
      } while (cursor);
      assert.equal(new Set(seen).size, seen.length, `no repeats: ${seen}`);
      assert.deepEqual([...seen].sort(), ALL);
    });
  }
});

describe("paging with a reranker past one long document", () => {
  // In keyword mode the first pool holds the long document and the four strong short ones:
  // enough for a first page, fewer than the reranker's ten. The weak ones only deeper reads find.
  const strong = ["t1", "t2", "t3", "t4"];
  const weak = Array.from({ length: 12 }, (_, i) => `s${i + 1}`);
  for (const mode of [undefined, "keyword"] as const) {
    it(`reranks the same window on every page in ${mode ?? "hybrid"} mode`, async () => {
      const dir = await tempDir("long-document-rerank");
      dirs.push(dir);
      const index = await LocalIndex.open({
        dir,
        embedder: new ScriptedEmbedder(),
        fields: FOLDER_FIELDS,
        // Favours a weak short document, which the window holds only once it reads past the pool.
        // Unless page 1 reranks the same window as the later pages, one page repeats a document
        // and s1 is never returned.
        reranker: rerankerOf(async (_, texts) => texts.map((t) => (/\bs1\b/.test(t) ? 1 : 0))),
      });
      locals.push(index);
      await putLong(index);
      await putShort(index, weak);
      for (const id of strong)
        await index.put({ id, markdown: `Lantern, lantern, lantern: ${id}.` });
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const r = await index.find({
          words: "lantern",
          limit: 2,
          ...(mode ? { mode } : {}),
          ...(cursor ? { cursor } : {}),
        });
        seen.push(...idsOf(r));
        cursor = r.nextCursor;
      } while (cursor);
      assert.equal(new Set(seen).size, seen.length, `no repeats: ${seen}`);
      assert.deepEqual([...seen].sort(), ["long", ...strong, ...weak].sort());
    });
  }
});

describe("a search where no document has many passages", () => {
  it("reads each ranking once, at the usual pool", async () => {
    const { index, reads } = await open();
    await putShort(index, SHORT);
    reads.length = 0;
    const r = await index.find({ words: "lantern", limit: 10 });
    assert.equal(r.hits.length, 8);
    assert.ok(reads.length > 0);
    assert.deepEqual(new Set(reads.map((x) => x.kind)), new Set(["text", "vector"]));
    // The full text once at the pool, and once more for the word's own best score, in one pass.
    assert.deepEqual(
      reads
        .filter((x) => x.kind === "text")
        .map((x) => x.limit)
        .sort((a, b) => b - a),
      [poolFor(10), 1],
    );
    assert.ok(reads.every((x) => x.kind === "text" || x.limit === poolFor(10)));
  });
});
