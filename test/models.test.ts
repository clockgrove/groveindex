import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadClap } from "../src/clap.ts";
import { GroveIndexError } from "../src/errors.ts";
import {
  CLAP_MANIFEST,
  TEXT_MANIFEST,
  RERANKER_MANIFEST,
  isPinned,
  type ModelManifest,
  PARAKEET_MANIFEST,
  SILERO_VAD_MANIFEST,
  WHISPER_MANIFEST,
} from "../src/model-manifest.ts";
import { loadTextModel, loadReranker } from "../src/text-model.ts";
import { loadWhisper } from "../src/whisper.ts";

async function rejection(p: Promise<unknown>): Promise<GroveIndexError> {
  try {
    await p;
  } catch (e) {
    assert.ok(e instanceof GroveIndexError);
    return e;
  }
  throw new Error("expected a rejection");
}

describe("embedder and transcriber manifests", () => {
  for (const [name, m] of [
    ["text", TEXT_MANIFEST],
    ["reranker", RERANKER_MANIFEST],
    ["clap", CLAP_MANIFEST],
    ["whisper", WHISPER_MANIFEST],
    ["parakeet", PARAKEET_MANIFEST],
    ["silero-vad", SILERO_VAD_MANIFEST],
  ] as const) {
    it(`pins ${name}: repository, revision, mirror, sha256 and bytes per file`, () => {
      assert.ok(m.repo);
      // A release file is under 2 GiB, so a model with a larger one has no mirror.
      const fits = m.files.every((f) => f.bytes < 2 ** 31);
      const mirror = `https://github.com/clockgrove/groveindex/releases/download/models-${m.id}`;
      assert.equal(m.mirrorBase, fits ? mirror : undefined);
      assert.ok(isPinned(m));
      for (const f of m.files) {
        assert.match(f.sha256, /^[0-9a-f]{64}$/);
        assert.ok(f.bytes > 0);
      }
    });
  }

  it("loads from an empty models folder only after naming the missing files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "models-"));
    try {
      const text = await rejection(loadTextModel(dir));
      assert.equal(text.code, "model_missing");
      assert.equal(text.details?.piece, "text");
      for (const f of TEXT_MANIFEST.files) assert.ok(text.message.includes(f.path), f.path);
      const reranker = await rejection(loadReranker(dir));
      assert.equal(reranker.code, "model_missing");
      assert.equal(reranker.details?.piece, "reranker");
      for (const f of RERANKER_MANIFEST.files) assert.ok(reranker.message.includes(f.path), f.path);
      const clap = await rejection(loadClap(dir));
      assert.equal(clap.code, "model_missing");
      for (const f of CLAP_MANIFEST.files) assert.ok(clap.message.includes(f.path), f.path);
      const whisper = await rejection(loadWhisper(dir));
      assert.equal(whisper.code, "model_missing");
      for (const f of WHISPER_MANIFEST.files) assert.ok(whisper.message.includes(f.path), f.path);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses a manifest without a dimension as an embedder", async () => {
    const e = await rejection(
      loadClap("unused", { ...CLAP_MANIFEST, dimension: undefined } as ModelManifest),
    );
    assert.equal(e.code, "invalid_input");
  });
});
