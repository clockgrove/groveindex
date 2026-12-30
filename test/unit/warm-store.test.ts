import assert from "node:assert/strict";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import * as arrow from "apache-arrow";
import { FOLDER_FORMAT_VERSION, FORMAT_TABLE } from "../../src/index-format.ts";
import { documentsTableName, LanceStore } from "../../src/lance-store.ts";
import { lazyEmbedder, lazySpeech } from "../../src/lazy-model.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST } from "../../src/model-manifest.ts";
import { defaultSpeechModel } from "@clockgrove/groveconvert/media";
import { speechManifests, speechModel } from "../../src/speech.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { modelFolder } from "../../src/setup.ts";
import { installedAudioModels, loadEmbedder } from "../../src/surface.ts";
import { spoken } from "../helpers/wav.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

test("warm opens existing Lance tables once and readiness follows the live root", async (t) => {
  const dir = await tempDir("warm");
  cleanupLast(t, dir);
  const root = join(dir, "store");
  const embedder = new ScriptedEmbedder();
  const options = { embedders: [embedder], fields: {} };
  const writer = await LanceStore.open(root, options);
  await writer.warm();
  assert.equal(await writer.ready(), false);
  await writer.recordEmbedders([
    { id: embedder.id, revision: embedder.revision, dimension: embedder.dimension },
  ]);
  await writer.recordBuiltFrom("tree", { head: "v1", at: "today" });
  writer.close();
  // Once to read, and once to load its indexes ahead.
  const twice = Array(2).fill(documentsTableName(options.embedders));
  const db = await lancedb.connect(root, { readConsistencyInterval: 0 });
  const opened = t.mock.method(db, "openTable");
  const reader = await LanceStore.open(root, {
    ...options,
    importLance: async () => ({ arrow, lancedb: { ...lancedb, connect: async () => db } }),
  });
  t.after(() => reader.close());
  assert.equal(await reader.ready(), true);
  assert.equal(opened.mock.callCount(), 0);
  await reader.warm();
  assert.deepEqual(
    opened.mock.calls.map((call) => call.arguments[0]).sort(),
    [FORMAT_TABLE, ...twice].sort(),
  );
  assert.equal((await reader.embedders())[0]?.id, embedder.id);
  assert.equal((await reader.builtFrom("tree"))?.head, "v1");
  assert.deepEqual(
    opened.mock.calls.map((call) => call.arguments[0]).sort(),
    [FORMAT_TABLE, ...twice].sort(),
  );
  const other = await lancedb.connect(root);
  try {
    const format = await other.openTable(FORMAT_TABLE);
    await format.update({ values: { formatVersion: FOLDER_FORMAT_VERSION + 1 } });
    format.close();
    await assert.rejects(reader.embedders(), { code: "index_format_unsupported" });
  } finally {
    other.close();
  }
  await rename(root, join(dir, "moved"));
  assert.equal(await reader.ready(), false);
  await mkdir(root);
  assert.equal(await reader.ready(), true);
});

test("warm shares one model load with queries and leaves speech cold", async (t) => {
  const load = t.mock.fn(async () => new ScriptedEmbedder());
  const speechLoad = t.mock.fn(async () => new ScriptedTranscriber());
  const model = lazyEmbedder(MODEL_MANIFEST, "image", load);
  const speech = lazySpeech(speechModel(defaultSpeechModel), speechLoad);
  assert.equal(model.ready?.(), false);
  assert.equal(load.mock.callCount(), 0);
  await Promise.all([model.warm?.(), model.warm?.()]);
  assert.equal(model.ready?.(), true);
  assert.equal(load.mock.callCount(), 1);
  await model.embedTexts(["query"]);
  await model.embedImages?.([Buffer.from("image")]);
  assert.equal(load.mock.callCount(), 1);
  assert.equal(speechLoad.mock.callCount(), 0);
  await speech.transcribe(spoken("speech"));
  await speech.transcribe(spoken("again"));
  assert.equal(speechLoad.mock.callCount(), 1);
});

test("a failed load stays cold and a later query can retry", async () => {
  let calls = 0;
  const model = lazyEmbedder(MODEL_MANIFEST, "image", async () => {
    if (++calls === 1) throw new Error("load failed");
    return new ScriptedEmbedder();
  });
  await assert.rejects(model.embedTexts(["query"]), /load failed/);
  assert.equal(model.ready?.(), false);
  await model.embedTexts(["query"]);
  assert.equal(model.ready?.(), true);
});

test("the surface selects installed audio and speech without loading weights", async (t) => {
  const models = await tempDir("cold");
  t.after(() => cleanup(models));
  for (const manifest of [CLAP_MANIFEST, ...speechManifests(defaultSpeechModel)]) {
    for (const file of manifest.files) {
      const path = join(modelFolder(models, manifest), file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "");
    }
  }
  const image = await loadEmbedder({ models });
  const { spaces, transcriber } = await installedAudioModels(models, {}, defaultSpeechModel);
  assert.equal(image.ready?.(), false);
  assert.equal(spaces?.[0]?.ready?.(), false);
  assert.equal(transcriber?.id, defaultSpeechModel);
});
