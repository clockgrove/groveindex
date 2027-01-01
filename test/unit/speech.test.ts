import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { defaultSpeechModel, speechModels } from "@clockgrove/groveconvert/media";
import { cudaHost } from "../../src/cuda.ts";
import { withDevice } from "../../src/device.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { isPinned } from "../../src/model-manifest.ts";
import {
  chooseSpeech,
  chosenSpeech,
  isSpeechModel,
  loadSpeech,
  speechManifests,
  speechModel,
} from "../../src/speech.ts";

const SPEECH_MODELS = Object.keys(speechModels);

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "speech-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("speech choices", () => {
  it("checks the shared runtime before opening Nano even when the model is missing", async (t) => {
    const host = { ...cudaHost };
    t.after(() => {
      Object.assign(cudaHost, host);
    });
    let checked = false;
    Object.assign(cudaHost, {
      platform: "linux",
      arch: "x64",
      driver: () => {
        checked = true;
        return false;
      },
    });
    await withDir(async (dir) => {
      await assert.rejects(
        withDevice("auto", () => loadSpeech("cohere-transcribe-2.0-nano", dir)),
        { code: "model_missing" },
      );
      assert.equal(checked, true);
    });
  });

  it("defaults when nothing is recorded", () =>
    withDir(async (dir) => {
      assert.equal(await chosenSpeech(dir), defaultSpeechModel);
      assert.equal(await chosenSpeech(join(dir, "absent")), defaultSpeechModel);
    }));

  it("round-trips each choice, creating the folder", () =>
    withDir(async (dir) => {
      const sub = join(dir, "a", "models");
      for (const id of SPEECH_MODELS) {
        await chooseSpeech(sub, id);
        assert.equal(await chosenSpeech(sub), id);
      }
    }));

  it("refuses an unknown or malformed record rather than fall back", () =>
    withDir(async (dir) => {
      for (const body of ['{"model":"nope"}', "not json", "[]", "null", '{"model":3}']) {
        await writeFile(join(dir, "speech.json"), body);
        await assert.rejects(chosenSpeech(dir), { code: "invalid_input" }, body);
      }
    }));

  it("refuses a record it cannot read rather than fall back", () =>
    withDir(async (dir) => {
      await mkdir(join(dir, "speech.json"));
      await assert.rejects(chosenSpeech(dir), (e: GroveIndexError) => {
        assert.equal(e.code, "invalid_input");
        assert.ok(e.message.includes("speech.json"));
        return true;
      });
    }));

  it("refuses to record an unknown choice", () =>
    withDir(async (dir) => {
      await assert.rejects(chooseSpeech(dir, "nope"), { code: "invalid_input" });
    }));

  it("refuses to load an unknown choice and lists the choices", async () => {
    const e = await loadSpeech("nope", "unused").catch((x) => x);
    assert.ok(e instanceof GroveIndexError);
    assert.equal(e.code, "invalid_input");
    for (const id of SPEECH_MODELS) assert.ok(String(e.hint).includes(id), id);
  });

  it("knows a choice by its id", () => {
    for (const id of SPEECH_MODELS) {
      assert.ok(isSpeechModel(id));
      assert.equal(speechModel(id).id, id);
    }
    assert.equal(isSpeechModel("nope"), false);
    assert.equal(isSpeechModel("toString"), false);
  });

  it("lists every manifest a choice needs, all pinned", () => {
    assert.deepEqual(
      speechManifests("whisper-large-v3-turbo").map((m) => m.id),
      ["whisper-large-v3-turbo"],
    );
    assert.deepEqual(
      speechManifests("parakeet-tdt-0.6b-v3").map((m) => m.id),
      ["parakeet-tdt-0.6b-v3", "silero-vad"],
    );
    for (const id of SPEECH_MODELS) {
      assert.ok(speechModel(id).title, id);
      for (const m of speechManifests(id)) assert.ok(isPinned(m), m.id);
    }
  });

  it("loads each choice only after naming the missing files", () =>
    withDir(async (dir) => {
      for (const id of SPEECH_MODELS) {
        const e = await loadSpeech(id, dir).catch((x) => x);
        assert.equal(e.code, "model_missing", id);
      }
    }));
});
