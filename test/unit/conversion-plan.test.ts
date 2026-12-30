import assert from "node:assert/strict";
import { copyFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import type { Converter } from "@clockgrove/groveconvert";
import { LocalIndex } from "../../src/local.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { spokenWav } from "../helpers/wav.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { textPng } from "../helpers/documents.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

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
      estimate: async () => ({
        mediaType: "text/html",
        bytes: 10,
        pages: 2,
        pagesExact: true,
        price: { usd: 0.004, source: "https://example.test/prices", read: "2026-12-01" },
      }),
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

it("a new document and its copy share one hosted conversion on the first run", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "a.html"), "<html><body>first</body></html>");
  await copyFile(join(folder, "a.html"), join(folder, "b.html"));
  const pending = await pendingSource(index, source());
  assert.deepEqual(converted, []);
  assert.deepEqual(pending.conversion, {
    files: 1,
    pages: 2,
    ids: ["a.html"],
    hosted: [{ converter: "reader", files: 1, pages: 2, price: { usd: 0.004 } }],
  });
  await syncSource(index, source());
  assert.deepEqual(converted, ["a.html"]);
  assert.equal((await index.status()).documents, 2);
});

it("a new image forecasts local OCR without running it", async (t) => {
  const { folder, index, source, converted } = await setup(t);
  await writeFile(join(folder, "scan.png"), await textPng("Copper falcons circle northward"));
  const pending = await pendingSource(index, source());
  assert.deepEqual(converted, []);
  assert.deepEqual(pending.conversion?.ids, ["scan.png"]);
  assert.equal(pending.conversion?.files, 1);
  assert.equal(pending.images, 1);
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

it("a new image preserves mixed estimates and the transcriber guard before rebuild", async (t) => {
  const folder = await tempDir("folder");
  const state = await tempDir("state");
  const dir = await tempDir("index");
  const model = new ScriptedTranscriber();
  const index = await LocalIndex.open({
    dir,
    fields: FOLDER_FIELDS,
    embedder: new ScriptedEmbedder(),
    spaces: [new ScriptedAudioEmbedder()],
    transcriber: { ...model, paid: true, transcribe: model.transcribe.bind(model) },
  });
  t.after(async () => {
    await index.close();
    await cleanup(folder, state, dir);
  });
  const converted: string[] = [];
  const source = () =>
    folderSource(folder, { stateDir: state, onConvert: (path) => converted.push(path) });
  await writeFile(join(folder, "talk.wav"), spokenWav("a walk by the harbour"));
  await writeFile(join(folder, "scan.png"), await textPng("Swifts circle the harbour"));
  const pending = await pendingSource(index, source());
  assert.deepEqual(converted, []);
  assert.equal(pending.images, 1);
  assert.equal(pending.audio, 1);
  assert.equal(pending.needsTranscriber, true);
  await syncSource(index, source(), { transcriber: model.id });
  const ids = ["scan.png", "talk.wav"];
  const before = await index.heldDocuments({ ids });
  assert.deepEqual(before.ids, ids);
  await writeFile(join(folder, "new.png"), await textPng("The boats return at dusk"));
  await assert.rejects(syncSource(index, source(), { rebuild: true }), {
    details: {
      reason: "transcriber_not_named",
      transcriber: model.id,
      paid: true,
      leavesMachine: false,
    },
  });
  assert.deepEqual(await index.heldDocuments({ ids }), before);
  assert.deepEqual(converted, ["scan.png"]);
});
