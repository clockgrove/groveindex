import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { isPinned } from "../src/model-manifest.ts";
import {
  chooseSpeech,
  chosenSpeech,
  DEFAULT_SPEECH_MODEL,
  isSpeechModel,
  loadSpeech,
  SPEECH_MODELS,
  SPEECH_TITLES,
  speechManifest,
  speechManifests,
} from "../src/speech.ts";

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "speech-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("speech choices", () => {
  it("defaults when nothing is recorded", () =>
    withDir(async (dir) => {
      assert.equal(await chosenSpeech(dir), DEFAULT_SPEECH_MODEL);
      assert.equal(await chosenSpeech(join(dir, "absent")), DEFAULT_SPEECH_MODEL);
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

  it("maps every choice to its pinned manifest", () => {
    for (const id of SPEECH_MODELS) {
      assert.ok(isSpeechModel(id));
      assert.equal(speechManifest(id).id, id);
      assert.ok(isPinned(speechManifest(id)), id);
    }
    assert.equal(isSpeechModel("nope"), false);
  });

  it("lists every manifest a choice needs, all pinned", () => {
    assert.deepEqual(
      speechManifests("whisper-large-v3-turbo").map((m) => m.id),
      ["whisper-large-v3-turbo"],
    );
    assert.deepEqual(
      speechManifests("parakeet-tdt-0.6b-v2").map((m) => m.id),
      ["parakeet-tdt-0.6b-v2", "silero-vad"],
    );
    for (const id of SPEECH_MODELS) {
      assert.ok(SPEECH_TITLES[id], id);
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
