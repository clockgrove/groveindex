import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadClap } from "../src/clap.ts";
import { GroveIndexError } from "../src/errors.ts";
import {
  CLAP_MANIFEST,
  isPinned,
  type ModelManifest,
  MOONSHINE_MANIFEST,
  WHISPER_MANIFEST,
  WHISPER_TURBO_MANIFEST,
} from "../src/model-manifest.ts";
import { loadMoonshine } from "../src/moonshine.ts";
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
    ["clap", CLAP_MANIFEST],
    ["whisper", WHISPER_MANIFEST],
    ["whisper-large-v3-turbo", WHISPER_TURBO_MANIFEST],
    ["moonshine-base", MOONSHINE_MANIFEST],
  ] as const) {
    it(`pins ${name}: repository, revision, mirror, sha256 and bytes per file`, () => {
      assert.ok(m.repo);
      assert.ok(m.mirrorBase.startsWith("https://"));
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
      const clap = await rejection(loadClap(dir));
      assert.equal(clap.code, "model_missing");
      for (const f of CLAP_MANIFEST.files) assert.ok(clap.message.includes(f.path), f.path);
      const whisper = await rejection(loadWhisper(dir));
      assert.equal(whisper.code, "model_missing");
      for (const f of WHISPER_MANIFEST.files) assert.ok(whisper.message.includes(f.path), f.path);
      const turbo = await rejection(loadWhisper(dir, WHISPER_TURBO_MANIFEST));
      assert.equal(turbo.code, "model_missing");
      for (const f of WHISPER_TURBO_MANIFEST.files)
        assert.ok(turbo.message.includes(f.path), f.path);
      const moonshine = await rejection(loadMoonshine(dir));
      assert.equal(moonshine.code, "model_missing");
      for (const f of MOONSHINE_MANIFEST.files)
        assert.ok(moonshine.message.includes(f.path), f.path);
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
