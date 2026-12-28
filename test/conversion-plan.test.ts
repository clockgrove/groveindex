import assert from "node:assert/strict";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Converter } from "@clockgrove/groveconvert";
import { folderSource } from "../src/folder.ts";
import { closeIndex, openSurfaceIndex } from "../src/surface.ts";
import { pendingSource, syncSource } from "../src/sync-source.ts";
import { textPng } from "./helpers/documents.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function setup(t: TestContext) {
  const folder = await tempDir("folder");
  const state = await tempDir("state");
  const dir = await tempDir("index");
  const index = await openSurfaceIndex({ folder, state, index: dir, embedder: "scripted" });
  t.after(async () => {
    await closeIndex(index);
    await cleanup(folder, state, dir);
  });
  const converted: string[] = [];
  const source = (model = "amber") => {
    const converter: Converter = {
      id: "reader",
      revision: "1",
      options: { model },
      accepts: ["text/html"],
      leavesMachine: true,
      paid: true,
      deterministic: true,
      available: async () => true,
      estimate: async () => ({ mediaType: "text/html", bytes: 10, pages: 2, pagesExact: true }),
      convert: async () => ({
        tree: {
          type: "root",
          children: [{ type: "paragraph", children: [{ type: "text", value: model }] }],
        },
        anchors: [],
        warnings: [],
        assets: [],
      }),
    };
    return folderSource(folder, {
      stateDir: state,
      converters: [converter],
      convertWith: [converter.id],
      retention: "provider-terms",
      onConvert: (path) => converted.push(path),
    });
  };
  return { folder, index, source, converted };
}

it("changed options make unchanged content pending and replace its text", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "a.html"), "<html><body>first</body></html>");
  await syncSource(index, source());
  assert.deepEqual(converted, ["a.html"]);
  const pending = await pendingSource(index, source("indigo"));
  assert.deepEqual(pending.conversion?.ids, ["a.html"]);
  assert.deepEqual(converted, ["a.html"]);
  await syncSource(index, source("indigo"));
  assert.deepEqual(converted, ["a.html", "a.html"]);
  assert.equal((await index.find({ words: "indigo", mode: "keyword" })).hits[0]?.id, "a.html");
  assert.deepEqual((await pendingSource(index, source("indigo"))).needed, []);
});

it("a copy of a converted document adds no pages or hosted work", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "a.html"), "<html><body>first</body></html>");
  await syncSource(index, source());
  await copyFile(join(folder, "a.html"), join(folder, "b.html"));
  const pending = await pendingSource(index, source());
  assert.deepEqual(pending.conversion, { files: 0, pages: 0, hosted: [], ids: [] });
  await syncSource(index, source());
  assert.deepEqual(converted, ["a.html"]);
});

it("a new image forecasts local OCR without running it", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "scan.png"), await textPng("Copper falcons circle northward"));
  const pending = await pendingSource(index, source());
  assert.deepEqual(converted, []);
  assert.deepEqual(pending.conversion?.ids, ["scan.png"]);
  assert.equal(pending.conversion?.files, 1);
  assert.deepEqual(pending.conversion?.hosted, []);
  await syncSource(index, source());
  assert.deepEqual(converted, ["scan.png"]);
});

it("listing, forecast and run stay in agreement across a mixed folder", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "a.html"), "<html><body>first</body></html>");
  await syncSource(index, source());
  converted.length = 0;
  await copyFile(join(folder, "a.html"), join(folder, "b.html"));
  await writeFile(join(folder, "c.html"), "<html><body>third</body></html>");
  const pending = await pendingSource(index, source());
  assert.deepEqual(converted, []);
  await syncSource(index, source());
  assert.deepEqual(converted, ["c.html"]);
  assert.deepEqual(pending.conversion?.ids, converted);
  assert.equal(pending.conversion?.pages, 2);
  assert.deepEqual((await pendingSource(index, source())).needed, []);
});
