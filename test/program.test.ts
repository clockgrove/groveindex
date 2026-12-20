import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  cosine,
  type Fields,
  type FieldValue,
  fuseHits,
  type Index,
  LocalIndex,
  openIndex,
  ScriptedEmbedder,
  type Source,
  type SourceDocument,
  syncSource,
  toBase64,
} from "@clockgrove/groveindex";

const FIELDS = {
  kind: "string",
  widthPx: "number",
  tags: "strings",
  release: "version",
} as const satisfies Fields;

const IMAGES: Record<string, { caption: string; fields: Record<string, FieldValue> }> = {
  lantern: {
    caption: "red lantern glowing on a porch",
    fields: { kind: "lamp", widthPx: 100, tags: ["warm", "night"], release: "9" },
  },
  garden: {
    caption: "blue lantern hanging in a garden",
    fields: { kind: "lamp", widthPx: 200, tags: ["cool"], release: "10" },
  },
  fern: {
    caption: "green fern growing in a forest",
    fields: { kind: "plant", widthPx: 300, tags: ["leaf", "cool"], release: "2" },
  },
  rose: {
    caption: "red rose blooming in a garden",
    fields: { kind: "plant", widthPx: 400, tags: ["warm"], release: "11" },
  },
  bridge: {
    caption: "stone bridge over a river",
    fields: { kind: "place", widthPx: 500, tags: ["night"], release: "1" },
  },
};

let folder: string;
let storeDir: string;
let index: Index;

function folderSource(root: string): Source {
  return {
    async list() {
      const sidecar = JSON.parse(await readFile(join(root, "fields.json"), "utf8"));
      const docs: SourceDocument[] = [];
      for (const name of (await readdir(root)).filter((n) => n.endsWith(".img")).sort()) {
        const id = name.replace(/\.img$/, "");
        const s = await stat(join(root, name));
        docs.push({
          id,
          uri: `img://${id}`,
          path: name,
          size: s.size,
          mtimeMs: s.mtimeMs,
          text: (await readFile(join(root, name), "utf8")).trim(),
          fields: sidecar[id],
        });
      }
      return docs;
    },
    async load(doc) {
      return {
        bytes: await readFile(join(root, doc.path)),
        views: [{ view: "", image: await readFile(join(root, doc.path)) }],
      };
    },
  };
}

const ids = async (q: Parameters<Index["find"]>[0]) =>
  (await index.find({ limit: 20, ...q })).hits.map((h) => h.id);
const sorted = async (q: Parameters<Index["find"]>[0]) => (await ids(q)).sort();

describe("a program that imports only groveindex", () => {
  before(async () => {
    const base = await mkdtemp(join(tmpdir(), "groveindex-program-"));
    folder = join(base, "images");
    storeDir = join(base, "store");
    await mkdir(folder);
    const sidecar: Record<string, unknown> = {};
    for (const [id, { caption, fields }] of Object.entries(IMAGES)) {
      await writeFile(join(folder, `${id}.img`), caption);
      sidecar[id] = fields;
    }
    await writeFile(join(folder, "fields.json"), JSON.stringify(sidecar));
    index = await openIndex({
      backend: "local",
      dir: storeDir,
      collection: "images",
      embedder: new ScriptedEmbedder(),
      fields: FIELDS,
    });
    const result = await syncSource(index, folderSource(folder));
    assert.equal(result.written, 5);
  });

  after(async () => {
    if (index instanceof LocalIndex) index.close();
    await rm(join(folder, ".."), { recursive: true, force: true });
  });

  it("finds by words", async () => {
    assert.equal((await ids({ words: "red lantern porch" }))[0], "lantern");
  });

  it("finds by a stored document", async () => {
    assert.equal((await ids({ like: { id: "lantern" } }))[0], "lantern");
    assert.equal((await ids({ like: { id: "lantern" } }))[1], "garden");
  });

  it("finds by raw image bytes", async () => {
    const image = Buffer.from("green fern growing in a forest");
    assert.equal((await ids({ like: { image: toBase64(image) } }))[0], "fern");
  });

  it("fuses words and an image, and the image list lifts", async () => {
    const wordsOnly = await ids({ words: "red" });
    const fused = await ids({
      words: "red",
      like: { image: toBase64(Buffer.from("blue lantern hanging in a garden")) },
    });
    assert.deepEqual(wordsOnly, ["lantern", "rose", "bridge", "fern", "garden"]);
    assert.deepEqual(fused, ["lantern", "rose", "garden", "bridge", "fern"]);
  });

  it("filters with =", async () => {
    assert.deepEqual(await sorted({ where: "kind=lamp" }), ["garden", "lantern"]);
  });

  it("filters with !=", async () => {
    assert.deepEqual(await sorted({ where: "kind!=lamp" }), ["bridge", "fern", "rose"]);
  });

  it("filters with <", async () => {
    assert.deepEqual(await sorted({ where: "widthPx<300" }), ["garden", "lantern"]);
  });

  it("filters with >", async () => {
    assert.deepEqual(await sorted({ where: "widthPx>400" }), ["bridge"]);
  });

  it("filters with <= inclusively", async () => {
    assert.deepEqual(await sorted({ where: "widthPx<=200" }), ["garden", "lantern"]);
  });

  it("filters with >= inclusively", async () => {
    assert.deepEqual(await sorted({ where: "widthPx>=400" }), ["bridge", "rose"]);
  });

  it("filters by list membership", async () => {
    assert.deepEqual(
      await sorted({ filter: [{ field: "kind", op: "in", value: ["plant", "place"] }] }),
      ["bridge", "fern", "rose"],
    );
  });

  it("filters by tag match", async () => {
    assert.deepEqual(await sorted({ where: "tags=night" }), ["bridge", "lantern"]);
  });

  it("orders versions by number, not text", async () => {
    assert.deepEqual(await sorted({ where: "release<10" }), ["bridge", "fern", "lantern"]);
  });

  it("ranks a set by distance, the odd one out first", async () => {
    const members = ["lantern", "garden", "rose", "bridge"];
    const { ranking } = await index.rank({ ids: members });
    assert.equal(ranking[0]?.id, "bridge");
    const embedder = new ScriptedEmbedder();
    const vectors = await embedder.embedImages(
      members.map((id) => Buffer.from(IMAGES[id]!.caption)),
    );
    const mean = (i: number) =>
      vectors.reduce((sum, v, j) => (j === i ? sum : sum + 1 - cosine(vectors[i]!, v)), 0) /
      (vectors.length - 1);
    const direct = members.map((id, i) => ({ id, distance: mean(i) }));
    direct.sort((a, b) => b.distance - a.distance);
    assert.equal(direct[0]?.id, "bridge");
  });

  it("composes its own ranking with the exported fuseHits", async () => {
    const lists = [
      (await index.find({ words: "red lantern", limit: 5 })).hits,
      (await index.find({ like: { id: "lantern" }, limit: 5 })).hits,
    ];
    const fused = fuseHits(lists);
    assert.equal(fused[0]?.id, "lantern");
    assert.ok(fused.length >= lists[0]!.length);
  });

  it("returns hits without a source path", async () => {
    const { hits } = await index.find({ words: "red", limit: 5 });
    assert.ok(hits.length > 0);
    for (const h of hits) assert.equal("path" in h, false);
  });
});
