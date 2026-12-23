import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { Converter } from "@clockgrove/groveconvert";
import { syncSource } from "../src/contract.ts";
import { FOLDER_FIELDS, folderSource } from "../src/folder.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import type { Retention, RouteFactory } from "../src/hosted/route.ts";
import { initializeFormat } from "../src/index-format.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import type { Source } from "../src/source.ts";
import { closeIndex, folderStatus, indexFolder, openSurfaceIndex } from "../src/surface.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));
const scratch = async (prefix: string) => {
  const dir = await tempDir(prefix);
  dirs.push(dir);
  return dir;
};

const factory: RouteFactory = (ctx) => ({
  async embed(_kind, items) {
    return items.map(() => new Array<number>(ctx.dimension).fill(1));
  },
});

const space = (retention: Retention) =>
  hostedEmbedder(
    {
      route: "gateway",
      retention,
      vendor: "openai",
      model: "text-embedding-3-large",
      key: { keyEnv: "K" },
      env: { K: "sk-1" },
      countTokens: (t) => t.split(" ").length,
    },
    { factory },
  );

const source: Source = {
  async list() {
    return [
      { id: "a", uri: "doc://a", path: "a.txt", version: "1", text: "red lantern", fields: {} },
    ];
  },
  async load() {
    return { bytes: new Uint8Array(), views: [] };
  },
};

describe("embedder retention in the record", () => {
  for (const kind of ["memory", "lance"] as const) {
    it(`records, widens and keeps provider terms (${kind} store)`, async () => {
      const dir = await scratch("ret");
      const memory = new MemoryStore();
      const run = async (retention: Retention) => {
        const index = await LocalIndex.open({
          dir,
          collection: "c",
          embedder: new ScriptedEmbedder(16),
          spaces: [space(retention)],
          fields: {},
          ...(kind === "memory" && { store: memory }),
        });
        try {
          await syncSource(index, source);
          return (await index.status()).retention;
        } finally {
          await index.close();
        }
      };
      const id = space("zero").id;
      assert.deepEqual(await run("zero"), [{ kind: "embedder", id, retention: "zero" }]);
      assert.deepEqual(await run("provider-terms"), [
        { kind: "embedder", id, retention: "provider-terms" },
      ]);
      assert.deepEqual(await run("zero"), [{ kind: "embedder", id, retention: "provider-terms" }]);
    });
  }

  it("widens the record before a query is embedded under provider terms", async () => {
    const dir = await scratch("ret-query");
    const memory = new MemoryStore();
    const open = (retention: Retention, readOnly = false) =>
      LocalIndex.open({
        dir,
        collection: "c",
        embedder: new ScriptedEmbedder(16),
        spaces: [space(retention)],
        fields: {},
        store: memory,
        ...(readOnly && { readOnly }),
      });
    const id = space("zero").id;
    const built = await open("zero");
    try {
      await syncSource(built, source);
    } finally {
      await built.close();
    }
    const readOnly = await open("provider-terms", true);
    try {
      await assert.rejects(readOnly.find({ words: "red", embedQuery: true }), {
        code: "invalid_input",
      });
      // a plain find leaves the space out rather than refuse, and records nothing
      const plain = await readOnly.find({ words: "red" });
      assert.deepEqual(plain.spacesLeftOut, [{ space: id, input: "words", reason: "read_only" }]);
      assert.deepEqual((await readOnly.status()).retention, [
        { kind: "embedder", id, retention: "zero" },
      ]);
    } finally {
      await readOnly.close();
    }
    const asking = await open("provider-terms");
    try {
      await asking.find({ words: "red", embedQuery: true });
      assert.deepEqual((await asking.status()).retention, [
        { kind: "embedder", id, retention: "provider-terms" },
      ]);
    } finally {
      await asking.close();
    }
  });

  it("reports no retention for an index of local spaces", async () => {
    const index = await LocalIndex.open({
      dir: await scratch("ret"),
      embedder: new ScriptedEmbedder(16),
      fields: {},
      store: new MemoryStore(),
    });
    try {
      await syncSource(index, source);
      assert.equal((await index.status()).retention, undefined);
    } finally {
      await index.close();
    }
  });

  it("rewrites an embedders table made before retention was recorded", async () => {
    const dir = await scratch("old");
    const emb = new ScriptedEmbedder(16);
    const lance = await import("@lancedb/lancedb");
    const arrow = await import("apache-arrow");
    await mkdir(dir, { recursive: true });
    const db = await lance.connect(dir);
    await initializeFormat(db);
    const old = new arrow.Schema([
      new arrow.Field("position", new arrow.Float64(), true),
      new arrow.Field("id", new arrow.Utf8(), false),
      new arrow.Field("revision", new arrow.Utf8(), false),
      new arrow.Field("dimension", new arrow.Float64(), true),
    ]);
    const table = await db.createEmptyTable("embedders", old, { mode: "overwrite" });
    await table.add([{ position: 0, id: emb.id, revision: emb.revision, dimension: 16 }]);
    const store = await LanceStore.open(dir, { embedders: [emb], fields: {} });
    try {
      assert.deepEqual(await store.embedders(), [
        { id: emb.id, revision: emb.revision, dimension: 16 },
      ]);
      await store.recordEmbedders([
        { id: emb.id, revision: emb.revision, dimension: 16, retention: "zero" },
      ]);
      assert.equal((await store.embedders())[0]?.retention, "zero");
    } finally {
      store.close();
    }
  });
});

describe("converter retention", () => {
  const hosted = (id: string, retention?: Retention): Converter => ({
    id,
    revision: "1",
    accepts: ["text/html"],
    leavesMachine: true,
    paid: true,
    deterministic: false,
    retention,
    available: async () => true,
    estimate: async () => ({ mediaType: "text/html", bytes: 1, pages: 1, pagesExact: true }),
    convert: async () => ({
      tree: {
        type: "root" as const,
        children: [
          { type: "paragraph" as const, children: [{ type: "text" as const, value: "x y" }] },
        ],
      },
      anchors: [],
      warnings: [],
      assets: [],
    }),
  });

  const open = async () =>
    LocalIndex.open({
      dir: await scratch("idx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
      store: new MemoryStore(),
    });
  const folderWith = async () => {
    const folder = await scratch("docs");
    await writeFile(join(folder, "page.html"), "<html><body><p>x</p></body></html>");
    return folder;
  };

  it("refuses a converter under the service's own terms until retention is given, then records it", async () => {
    const folder = await folderWith();
    const stateDir = await scratch("state");
    const converters = [hosted("vendor-ocr")];
    const index = await open();
    try {
      const make = (retention?: Retention) =>
        folderSource(folder, {
          stateDir,
          converters,
          convertWith: ["vendor-ocr"],
          ...(retention && { retention }),
        });
      await assert.rejects(
        syncSource(index, make()),
        (e: { code?: string; details?: Record<string, unknown> }) =>
          e.code === "invalid_input" &&
          e.details?.option === "retention" &&
          e.details?.converter === "vendor-ocr",
      );
      assert.equal((await make().conversionStatus?.())?.retention, undefined);
      await syncSource(index, make("provider-terms"));
      assert.deepEqual((await make().conversionStatus?.())?.retention, [
        { converter: "vendor-ocr", retention: "provider-terms" },
      ]);
      assert.deepEqual((await index.status()).retention, undefined);
    } finally {
      await index.close();
    }
  });

  it("runs a converter declaring zero retention by default and records zero; folderStatus lists it", async () => {
    const folder = await folderWith();
    const state = await scratch("state");
    const index = await openSurfaceIndex({
      folder,
      index: await scratch("index"),
      state,
      embedder: "scripted",
    });
    try {
      const named = {
        state,
        convertWith: ["routed-ocr"],
        converters: [hosted("routed-ocr", "zero")],
      };
      await indexFolder(index, folder, named);
      const status = await folderStatus(index, folder, named);
      assert.deepEqual(status.retention, [
        { kind: "converter", id: "routed-ocr", retention: "zero" },
      ]);

      const direct = { ...named, convertWith: ["vendor-ocr"], converters: [hosted("vendor-ocr")] };
      await assert.rejects(indexFolder(index, folder, direct), { code: "invalid_input" });
      await indexFolder(index, folder, { ...direct, retention: "provider-terms" });
      const after = await folderStatus(index, folder, { ...direct, retention: "provider-terms" });
      assert.deepEqual(after.conversion?.retention, [
        { converter: "vendor-ocr", retention: "provider-terms" },
      ]);
      assert.deepEqual(after.retention, [
        { kind: "converter", id: "vendor-ocr", retention: "provider-terms" },
      ]);
    } finally {
      await closeIndex(index);
    }
  });
});
