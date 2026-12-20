import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { PNG } from "pngjs";
import { flattenPng } from "../src/flatten.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { checkFields, type Fields, type FilterTerm, type Row, type Store } from "../src/store.ts";
import { LanceStore } from "../src/lance-store.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const emb = new ScriptedEmbedder();
const FIELDS = {
  kind: "string",
  state: "string",
  tags: "strings",
  widthPx: "number",
} as const satisfies Fields;
const captions: Record<string, Record<string, string | string[]>> = {
  "red lantern on a porch": { kind: "sprite", state: "approved", tags: ["light"] },
  "blue crystal in a cave": { kind: "sprite", state: "pending", tags: ["gem"] },
  "stone bridge at dawn": { kind: "tile", state: "approved", tags: [] },
};

async function rowsFor(): Promise<Row[]> {
  const rows: Row[] = [];
  for (const [caption, f] of Object.entries(captions)) {
    const [imageVec] = await emb.embedImages([Buffer.from(caption)]);
    const [textVec] = await emb.embedTexts([caption]);
    rows.push({
      key: caption,
      tree: "t",
      id: caption,
      uri: `doc://${caption}`,
      path: `${caption}.png`,
      sha256: "x",
      view: "",
      text: caption,
      imageVec,
      textVec,
      fields: { ...f, ...(widths[caption] !== undefined && { widthPx: widths[caption] }) },
    });
  }
  return rows;
}

async function filled() {
  const store = new MemoryStore(FIELDS);
  await store.upsert(await rowsFor());
  return store;
}

const widths: Record<string, number> = {
  "red lantern on a porch": 64,
  "blue crystal in a cave": 128,
};

describe("scripted embedder", () => {
  it("is deterministic, 768-dimensional and unit length", async () => {
    const [a] = await emb.embedTexts(["lantern"]);
    const [b] = await new ScriptedEmbedder().embedTexts(["lantern"]);
    assert.deepEqual(a, b);
    assert.equal(a?.length, 768);
    assert.ok(Math.abs(Math.hypot(...(a as Float32Array)) - 1) < 1e-5);
  });
});

describe("memory store", () => {
  it("answers vector queries exactly", async () => {
    const store = await filled();
    const [q] = await emb.embedTexts(["red lantern"]);
    for (const column of ["imageVec", "textVec"] as const) {
      const hits = await store.query({ vector: { column, value: q as Float32Array }, limit: 2 });
      assert.equal(hits[0]?.row.id, "red lantern on a porch");
      assert.equal(hits.length, 2);
    }
  });

  it("answers full-text queries", async () => {
    const hits = await (await filled()).query({ text: "bridge dawn", limit: 5 });
    assert.deepEqual(
      hits.map((h) => h.row.id),
      ["stone bridge at dawn"],
    );
  });

  it("answers filtered queries and only returns matching rows", async () => {
    const store = await filled();
    const a = await store.query({
      filter: [{ field: "state", op: "=", value: "approved" }],
      limit: 10,
    });
    assert.equal(a.length, 2);
    const b = await store.query({
      filter: [
        { field: "kind", op: "=", value: "sprite" },
        { field: "tags", op: "has", value: "gem" },
      ],
      limit: 10,
    });
    assert.deepEqual(
      b.map((h) => h.row.id),
      ["blue crystal in a cave"],
    );
    const [q] = await emb.embedTexts(["lantern"]);
    const c = await store.query({
      vector: { column: "textVec", value: q as Float32Array },
      filter: [{ field: "state", op: "!=", value: "approved" }],
      limit: 10,
    });
    assert.deepEqual(
      c.map((h) => h.row.fields.state),
      ["pending"],
    );
  });

  it("removes rows and records what was built from what", async () => {
    const store = await filled();
    await store.remove(["stone bridge at dawn"]);
    assert.equal((await store.query({ limit: 10 })).length, 2);
    await store.recordBuiltFrom("t", { head: "abc", at: "now" });
    assert.equal((await store.builtFrom("t"))?.head, "abc");
  });
});

/** The queries every store answers alike. */
function suite(name: string, open: () => Promise<{ store: Store; close: () => Promise<void> }>) {
  describe(name, () => {
    it("filters by a declared camelCase number field, a strings field, in, <= and >=", async () => {
      const { store, close } = await open();
      try {
        await store.upsert(await rowsFor());
        const ids = async (filter: FilterTerm[]) =>
          (await store.query({ filter, limit: 10 })).map((h) => h.row.id);
        const lantern = "red lantern on a porch";
        const crystal = "blue crystal in a cave";
        assert.deepEqual(await ids([{ field: "widthPx", op: ">=", value: 64 }]), [
          crystal,
          lantern,
        ]);
        assert.deepEqual(await ids([{ field: "widthPx", op: "<=", value: 64 }]), [lantern]);
        assert.deepEqual(await ids([{ field: "widthPx", op: ">", value: 64 }]), [crystal]);
        assert.deepEqual(await ids([{ field: "widthPx", op: "!=", value: 64 }]), [crystal]);
        assert.deepEqual(await ids([{ field: "tags", op: "has", value: "gem" }]), [crystal]);
        assert.deepEqual(await ids([{ field: "tags", op: "has", value: "nothing" }]), []);
        assert.deepEqual(await ids([{ field: "kind", op: "in", value: ["tile", "nothing"] }]), [
          "stone bridge at dawn",
        ]);
        assert.deepEqual(await ids([{ field: "kind", op: "in", value: [] }]), []);
        assert.deepEqual(await ids([{ field: "kind", op: "!=", value: "sprite" }]), [
          "stone bridge at dawn",
        ]);
        const [hit] = await store.query({
          filter: [{ field: "widthPx", op: "=", value: 128 }],
          limit: 1,
        });
        assert.deepEqual(hit?.row.fields, {
          kind: "sprite",
          state: "pending",
          tags: ["gem"],
          widthPx: 128,
        });
      } finally {
        await close();
      }
    });

    it("reset drops rows, sources, built-from and the embedder, and keeps vectors on request", async () => {
      const { store, close } = await open();
      try {
        await store.upsert(await rowsFor());
        await store.putSources([
          { tree: "t", path: "p", size: 1, mtimeMs: 2, sha256: "s", meta: "m" },
        ]);
        await store.recordBuiltFrom("t", { head: "h", at: "now" });
        await store.recordEmbedder({ id: "e", revision: "1", dimension: 3 });
        await store.cacheVectors("e@1", [
          { sha256: "s", view: "", vec: new Float32Array([1, 2, 3]) },
        ]);
        const cached = () => store.cachedVectors("e@1", [{ sha256: "s", view: "" }]);
        await store.reset({ keepVectors: true });
        assert.deepEqual(await store.query({ limit: 10 }), []);
        assert.deepEqual(await store.sources("t"), []);
        assert.equal(await store.builtFrom("t"), undefined);
        assert.equal(await store.embedder(), undefined);
        assert.equal((await cached()).length, 1);
        await store.reset({ keepVectors: false });
        assert.equal((await cached()).length, 0);
      } finally {
        await close();
      }
    });
  });
}

suite("memory store, declared fields", async () => ({
  store: new MemoryStore(FIELDS),
  close: async () => {},
}));

suite("LanceDB store, declared fields", async () => {
  const dir = await tempDir("lance");
  const store = await LanceStore.open(dir, { embedder: emb, fields: FIELDS });
  return {
    store,
    close: async () => {
      store.close();
      await cleanup(dir);
    },
  };
});

describe("LanceDB store tables", () => {
  it("keeps two declarations in different tables, so a changed declaration starts empty", async () => {
    const dir = await tempDir("lance");
    const a = await LanceStore.open(dir, { embedder: emb, fields: FIELDS });
    const b = await LanceStore.open(dir, {
      embedder: emb,
      fields: { ...FIELDS, extra: "string" },
    });
    try {
      await a.upsert(await rowsFor());
      assert.equal((await a.query({ limit: 10 })).length, 3);
      assert.deepEqual(await b.query({ limit: 10 }), []);
      await b.upsert((await rowsFor()).slice(0, 1));
      assert.equal((await a.query({ limit: 10 })).length, 3);
      assert.equal((await b.query({ limit: 10 })).length, 1);
    } finally {
      a.close();
      b.close();
      await cleanup(dir);
    }
  });
});

describe("field declarations", () => {
  it("accepts valid names and refuses fixed columns, bad names and unknown types", () => {
    assert.deepEqual(checkFields(FIELDS), FIELDS);
    for (const bad of [
      { text: "string" },
      { fields: "string" },
      { "1x": "string" },
      { "a-b": "string" },
      { ok: "date" },
    ])
      assert.throws(() => checkFields(bad as unknown as Fields), { code: "invalid_input" });
  });
});

describe("flattening", () => {
  it("composites transparent pixels onto the fixed white background", () => {
    const png = new PNG({ width: 2, height: 1 });
    png.data.set([255, 0, 0, 0, 0, 0, 0, 255]);
    const flat = flattenPng(PNG.sync.write(png));
    assert.deepEqual([...flat.data], [255, 255, 255, 0, 0, 0]);
  });
});
