import assert from "node:assert/strict";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";
import { PNG } from "pngjs";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import { flattenPng } from "../../src/flatten.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import {
  checkFields,
  type Fields,
  type FilterTerm,
  type Row,
  type Store,
} from "../../src/store.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

const emb = new ScriptedEmbedder();
const audio = new ScriptedAudioEmbedder();
const FIELDS = {
  kind: "string",
  state: "string",
  tags: "strings",
  widthPx: "number",
} as const satisfies Fields;
const captions: Record<string, Record<string, string | string[]>> = {
  "red lantern on a porch": { kind: "photo", state: "approved", tags: ["light"] },
  "blue crystal in a cave": { kind: "photo", state: "pending", tags: ["gem"] },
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
      viewKind: "image",
      text: caption,
      vectors: { imageVec: imageVec as Float32Array, textVec: textVec as Float32Array },
      fields: { ...f, ...(widths[caption] !== undefined && { widthPx: widths[caption] }) },
    });
  }
  return rows;
}

async function filled() {
  const store = new MemoryStore();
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
    for (const space of ["imageVec", "textVec"] as const) {
      const hits = await store.query({ vector: { space, value: q as Float32Array }, limit: 2 });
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
        { field: "kind", op: "=", value: "photo" },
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
      vector: { space: "textVec", value: q as Float32Array },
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
        assert.deepEqual(
          (await ids([{ field: "widthPx", op: "!=", value: 64 }])).sort(),
          [crystal, "stone bridge at dawn"].sort(),
        );
        assert.deepEqual(await ids([{ field: "tags", op: "has", value: "gem" }]), [crystal]);
        assert.deepEqual(await ids([{ field: "tags", op: "has", value: "nothing" }]), []);
        assert.deepEqual(await ids([{ field: "kind", op: "in", value: ["tile", "nothing"] }]), [
          "stone bridge at dawn",
        ]);
        assert.deepEqual(await ids([{ field: "kind", op: "in", value: [] }]), []);
        assert.deepEqual(await ids([{ field: "kind", op: "!=", value: "photo" }]), [
          "stone bridge at dawn",
        ]);
        const [hit] = await store.query({
          filter: [{ field: "widthPx", op: "=", value: 128 }],
          limit: 1,
        });
        assert.deepEqual(hit?.row.fields, {
          kind: "photo",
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
          { tree: "t", path: "p", origin: "source", version: "1:2", sha256: "s", meta: "m" },
        ]);
        await store.recordBuiltFrom("t", { head: "h", at: "now" });
        await store.recordEmbedders([{ id: "e", revision: "1", dimension: 3 }]);
        await store.cacheVectors("e@1", [
          { sha256: "s", view: "", vec: new Float32Array([1, 2, 3]) },
        ]);
        const cached = () => store.cachedVectors("e@1", [{ sha256: "s", view: "" }]);
        await store.reset({ keepVectors: true });
        assert.deepEqual(await store.query({ limit: 10 }), []);
        assert.deepEqual(await store.sources("t"), []);
        assert.equal(await store.builtFrom("t"), undefined);
        assert.deepEqual(await store.embedders(), []);
        assert.equal((await cached()).length, 1);
        await store.reset({ keepVectors: false });
        assert.equal((await cached()).length, 0);
      } finally {
        await close();
      }
    });
    it("keeps a job ledger per embedder and drops it with the vector cache", async () => {
      const { store, close } = await open();
      try {
        const keys = [
          { sha256: "a", view: "" },
          { sha256: "a", view: "#video" },
          { sha256: "b", view: "#audio" },
        ];
        assert.deepEqual(await store.jobs("/t/e@1", []), []);
        await store.recordJobs("/t/e@1", []);
        assert.deepEqual(await store.jobs("/t/e@1", keys), []);
        const ready = {
          sha256: "a",
          view: "#video",
          job: "j2",
          segments: [{ startS: 0, endS: 6 }, {}],
        };
        await store.recordJobs("/t/e@1", [{ sha256: "a", view: "", job: "j1" }, ready]);
        const byView = async (e: string) =>
          (await store.jobs(e, keys)).sort((x, y) => x.view.localeCompare(y.view));
        assert.deepEqual(await byView("/t/e@1"), [{ sha256: "a", view: "", job: "j1" }, ready]);
        assert.deepEqual(await byView("/t/e@2"), []);
        await store.recordJobs("/t/e@1", [{ sha256: "a", view: "", job: "j3" }]);
        assert.deepEqual(
          (await store.jobs("/t/e@1", [keys[0] as (typeof keys)[0]])).map((j) => j.job),
          ["j3"],
        );
        await store.removeJobs("/t/e@1", []);
        await store.removeJobs("/t/e@1", [keys[0] as (typeof keys)[0]]);
        assert.deepEqual(await byView("/t/e@1"), [ready]);
        await store.reset({ keepVectors: true });
        assert.deepEqual(await byView("/t/e@1"), [ready]);
        await store.resetTree("t", { keepVectors: true });
        assert.deepEqual(await byView("/t/e@1"), [ready]);
        await store.resetTree("t", { keepVectors: false });
        assert.deepEqual(await byView("/t/e@1"), []);
        await store.recordJobs("/t/e@1", [ready]);
        await store.reset({ keepVectors: false });
        assert.deepEqual(await byView("/t/e@1"), []);
      } finally {
        await close();
      }
    });
  });
}

/** Two spaces of different dimensions in one rows table. */
function spacesSuite(
  name: string,
  open: () => Promise<{ store: Store; close: () => Promise<void> }>,
) {
  describe(name, () => {
    const row = (
      key: string,
      kind: Row["viewKind"],
      vectors: Row["vectors"],
      extra: Partial<Row> = {},
    ): Row => ({
      key,
      tree: "t",
      id: key,
      uri: `doc://${key}`,
      path: key,
      sha256: key,
      view: "",
      viewKind: kind,
      fields: {},
      vectors,
      ...extra,
    });

    async function fill(store: Store) {
      const [img] = await emb.embedImages([Buffer.from("red lantern")]);
      const [txt] = await emb.embedTexts(["red lantern"]);
      const [clip] = await audio.embedAudio([Buffer.from("red lantern")]);
      const [aTxt] = await audio.embedTexts(["red lantern"]);
      await store.upsert([
        row("image", "image", { scripted: img as Float32Array }),
        row("text", "text", {
          scripted: txt as Float32Array,
          "scripted-audio": aTxt as Float32Array,
        }),
        row(
          "clip",
          "audio",
          { "scripted-audio": clip as Float32Array },
          { anchor: { startS: 5, endS: 10 }, text: "red lantern" },
        ),
        row("bare", "transcript", {}),
      ]);
      await store.optimize();
    }

    it("queries each space, skips rows without its vector and narrows by kind", async () => {
      const { store, close } = await open();
      try {
        await fill(store);
        const [q] = await emb.embedTexts(["red lantern"]);
        const [qa] = await audio.embedTexts(["red lantern"]);
        const keys = async (query: Parameters<Store["query"]>[0]) =>
          (await store.query(query)).map((h) => h.row.key);
        const scripted = { space: "scripted", value: q as Float32Array };
        const scriptedAudio = { space: "scripted-audio", value: qa as Float32Array };
        assert.deepEqual((await keys({ vector: scripted, limit: 10 })).sort(), ["image", "text"]);
        assert.deepEqual((await keys({ vector: scriptedAudio, limit: 10 })).sort(), [
          "clip",
          "text",
        ]);
        assert.deepEqual(await keys({ vector: scriptedAudio, kinds: ["audio"], limit: 10 }), [
          "clip",
        ]);
        assert.deepEqual(await keys({ kinds: ["audio", "transcript"], limit: 10 }), [
          "bare",
          "clip",
        ]);
        assert.deepEqual(await keys({ text: "lantern", kinds: ["audio"], limit: 10 }), ["clip"]);
        assert.deepEqual(await keys({ kinds: [], limit: 10 }), []);
      } finally {
        await close();
      }
    });

    it("returns each row's vectors, kind and anchor as stored", async () => {
      const { store, close } = await open();
      try {
        await fill(store);
        const hits = await store.query({
          kinds: ["audio", "image"],
          vectors: true,
          limit: 10,
        });
        const clip = hits.find((h) => h.row.key === "clip")?.row;
        assert.deepEqual(clip?.anchor, { startS: 5, endS: 10 });
        assert.deepEqual(Object.keys(clip?.vectors ?? {}), ["scripted-audio"]);
        assert.equal(clip?.vectors?.["scripted-audio"]?.length, 512);
        const image = hits.find((h) => h.row.key === "image")?.row;
        assert.equal(image?.anchor, undefined);
        assert.equal(image?.vectors?.scripted?.length, 768);
      } finally {
        await close();
      }
    });

    it("lists the recorded embedders in order, one per space", async () => {
      const { store, close } = await open();
      try {
        assert.deepEqual(await store.embedders(), []);
        const records = [emb, audio].map((e) => ({
          id: e.id,
          revision: e.revision,
          dimension: e.dimension,
        }));
        await store.recordEmbedders(records);
        assert.deepEqual(await store.embedders(), records);
        await store.recordEmbedders(records.slice().reverse());
        assert.deepEqual(await store.embedders(), records.slice().reverse());
      } finally {
        await close();
      }
    });
  });
}

spacesSuite("memory store, two spaces", async () => ({
  store: new MemoryStore(),
  close: async () => {},
}));

spacesSuite("LanceDB store, two spaces", async () => {
  const dir = await tempDir("lance");
  const store = await LanceStore.open(dir, { embedders: [emb, audio], fields: {} });
  return {
    store,
    close: async () => {
      store.close();
      await cleanup(dir);
    },
  };
});

describe("LanceDB store, spaces whose ids differ only in punctuation", () => {
  it("keeps one vector column per space, so neither space's vectors overwrite the other's", async () => {
    const dir = await tempDir("lance");
    const dashed = Object.assign(new ScriptedEmbedder(8), { id: "model-a" });
    const underscored = Object.assign(new ScriptedEmbedder(16), { id: "model_a" });
    const store = await LanceStore.open(dir, { embedders: [dashed, underscored], fields: {} });
    try {
      const [a] = await dashed.embedTexts(["red lantern"]);
      const [b] = await underscored.embedTexts(["red lantern"]);
      await store.upsert([
        {
          key: "k",
          tree: "t",
          id: "k",
          uri: "doc://k",
          path: "k",
          sha256: "k",
          view: "",
          viewKind: "text",
          fields: {},
          vectors: { "model-a": a as Float32Array, model_a: b as Float32Array },
        },
      ]);
      const [hit] = await store.query({ vectors: true, limit: 1 });
      assert.equal(hit?.row.vectors?.["model-a"]?.length, 8);
      assert.equal(hit?.row.vectors?.model_a?.length, 16);
    } finally {
      store.close();
      await cleanup(dir);
    }
  });
});

suite("memory store, declared fields", async () => ({
  store: new MemoryStore(),
  close: async () => {},
}));

suite("LanceDB store, declared fields", async () => {
  const dir = await tempDir("lance");
  const store = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
  return {
    store,
    close: async () => {
      store.close();
      await cleanup(dir);
    },
  };
});

describe("LanceDB store tables", () => {
  it("ignores ordinary files with a Lance suffix on first write", async () => {
    const dir = await tempDir("lance");
    const file = join(dir, "report.lance");
    await writeFile(file, "report");
    const store = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    try {
      assert.equal(await store.format(), undefined);
      await store.upsert(await rowsFor());
      assert.equal((await store.format())?.formatVersion, FOLDER_FORMAT_VERSION);
      assert.equal(await readFile(file, "utf8"), "report");
    } finally {
      store.close();
      await cleanup(dir);
    }
  });

  it("publishes the first format table only after creation completes", async (t) => {
    const dir = await tempDir("lance");
    const options = { embedders: [emb], fields: FIELDS };
    const reader = await LanceStore.open(dir, options);
    const writer = await LanceStore.open(dir, options);
    const db = await (await import("@lancedb/lancedb")).connect(dir);
    const create = db.createTable;
    let observed = false;
    t.mock.method(
      Object.getPrototypeOf(db),
      "createTable",
      async function (this: typeof db, ...args: Parameters<typeof create>) {
        const table = await create.call(this, ...args);
        if (args[0] === "index_format") {
          assert.equal(await reader.format(), undefined);
          observed = true;
        }
        return table;
      },
    );
    try {
      await writer.upsert(await rowsFor());
      assert.ok(observed);
      assert.equal((await reader.format())?.formatVersion, FOLDER_FORMAT_VERSION);
    } finally {
      db.close();
      reader.close();
      writer.close();
      await cleanup(dir);
    }
  });

  it("records the first writer and refreshes the root record on a later delete", async () => {
    const dir = await tempDir("lance");
    const store = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    const db = await (await import("@lancedb/lancedb")).connect(dir, {
      readConsistencyInterval: 0,
    });
    try {
      assert.equal(await store.format(), undefined);
      assert.deepEqual(await db.tableNames(), []);
      await store.upsert(await rowsFor());
      const { default: pkg } = await import("../../package.json", { with: { type: "json" } });
      const expected = {
        formatVersion: FOLDER_FORMAT_VERSION,
        groveIndexVersion: pkg.version,
        lanceVersion: pkg.dependencies["@lancedb/lancedb"],
      };
      assert.deepEqual(await store.format(), expected);
      const table = await db.openTable("index_format");
      const old = { groveIndexVersion: "0.0.1", lanceVersion: "0.0.2" };
      await table.update({ values: old });
      assert.deepEqual(await store.format(), { ...expected, ...old });
      await store.remove(["obsolete"]);
      assert.deepEqual(await store.format(), expected);
      await table.update({ values: { formatVersion: FOLDER_FORMAT_VERSION + 1 } });
      await assert.rejects(store.reset({ keepVectors: false }), {
        code: "index_format_unsupported",
      });
      table.close();
      await db.dropTable("index_format");
      await assert.rejects(store.collections(), { code: "index_format_unsupported" });
      await assert.rejects(store.upsert(await rowsFor()), { code: "index_format_unsupported" });
    } finally {
      store.close();
      db.close();
      await cleanup(dir);
    }
  });

  it("splits words for the text index the same way whatever LanceDB's defaults are", async (t) => {
    const dir = await tempDir("text-index");
    cleanupLast(t, dir);
    const s = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    t.after(() => s.close());
    await s.upsert(await rowsFor());
    await s.optimize();
    const [table] = (await readdir(dir)).filter((name) => name.startsWith("documents_"));
    const db = await connect(dir);
    const rows = await db.openTable(table!.replace(/\.lance$/, ""));
    const index = (await rows.listIndices()).find((i) => i.columns.includes("_searchText"));
    assert.deepEqual(index?.indexDetails, {
      lance_tokenizer: "text",
      base_tokenizer: "icu",
      language: "English",
      with_position: true,
      max_token_length: 40,
      lower_case: true,
      stem: true,
      remove_stop_words: false,
      custom_stop_words: null,
      ascii_folding: true,
      min_ngram_length: 3,
      max_ngram_length: 3,
      prefix_only: false,
      block_size: 128,
      split_identifiers: false,
      split_on_numerics: false,
      preserve_original: false,
      index_operators: false,
    });
  });

  it("finds rows of a kind through an index, and reads a row's search words only to write it again", async (t) => {
    const dir = await tempDir("kinds");
    cleanupLast(t, dir);
    const s = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    t.after(() => s.close());
    const [first, ...rest] = await rowsFor();
    await s.upsert([{ ...first!, searchText: "a harbour at night" }, ...rest]);
    await s.optimize();
    const [table] = (await readdir(dir)).filter((name) => name.startsWith("documents_"));
    const db = await connect(dir);
    t.after(() => db.close());
    const rows = await db.openTable(table!.replace(/\.lance$/, ""));
    const plan = await rows.query().where("viewKind IN ('image', 'text')").explainPlan(true);
    assert.match(plan, /ScalarIndexQuery.*viewKind/);
    assert.equal((await s.query({ limit: 9, kinds: ["image"] })).length, 3);

    const query = { text: "harbour", limit: 1 };
    const [found] = await s.query(query);
    assert.equal(found?.row.key, first!.key);
    assert.equal(found?.row.searchText, undefined);
    const [whole] = await s.query({ ...query, vectors: true });
    assert.equal(whole?.row.searchText, "a harbour at night");
    await s.upsert([whole!.row as Row]);
    assert.equal((await s.query(query))[0]?.row.key, first!.key);
  });

  it("keeps recorded jobs when the store is reopened", async () => {
    const dir = await tempDir("lance");
    const job = { sha256: "a", view: "#video", job: "j", segments: [{ startS: 1 }] };
    const first = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    await first.recordJobs("e@1", [job]);
    first.close();
    const second = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    try {
      assert.deepEqual(await second.jobs("e@1", [{ sha256: "a", view: "#video" }]), [job]);
    } finally {
      second.close();
      await cleanup(dir);
    }
  });

  it("shares its rows between two declarations, each reading the fields it knows", async () => {
    const dir = await tempDir("lance");
    const a = await LanceStore.open(dir, { embedders: [emb], fields: FIELDS });
    const b = await LanceStore.open(dir, {
      embedders: [emb],
      fields: { ...FIELDS, extra: "string" },
    });
    try {
      await a.upsert(await rowsFor());
      assert.equal((await a.query({ limit: 10 })).length, 3);
      assert.equal((await b.query({ limit: 10 })).length, 3);
      const first = (await rowsFor())[0]!;
      await b.upsert([{ ...first, fields: { ...first.fields, extra: "yes" } }]);
      const read = async (store: LanceStore) =>
        (await store.query({ limit: 10 })).find((h) => h.row.key === first.key)?.row.fields;
      assert.deepEqual(await read(a), first.fields);
      assert.deepEqual(await read(b), { ...first.fields, extra: "yes" });
      assert.equal((await a.query({ limit: 10 })).length, 3);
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
      { viewKind: "string" },
      { vec_scripted: "string" },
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
