import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { CLAP_DTYPES, CLAP_VARIANTS, type ClapVariant } from "../../bench/media/clap.ts";
import { loadClap } from "../../src/clap.ts";
import { isPinned } from "../../src/model-manifest.ts";

const variants = Object.keys(CLAP_VARIANTS) as ClapVariant[];

describe("bench CLAP variants", () => {
  it("offers fp32 and q8", () => {
    assert.deepEqual([...CLAP_DTYPES], ["fp32", "q8"]);
  });

  for (const v of variants) {
    it(`${v} is pinned and lists both audio models and the quantized text model`, () => {
      const m = CLAP_VARIANTS[v];
      assert.ok(isPinned(m));
      const paths = m.files.map((f) => f.path);
      for (const p of [
        "onnx/audio_model.onnx",
        "onnx/audio_model_quantized.onnx",
        "onnx/text_model_quantized.onnx",
      ])
        assert.ok(paths.includes(p), p);
    });

    it(`${v} still refuses a folder missing its files, for either dtype`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "clap-"));
      try {
        for (const audioDtype of CLAP_DTYPES) {
          await assert.rejects(
            loadClap(dir, CLAP_VARIANTS[v], { audioDtype }),
            (e: { code?: string; message: string }) =>
              e.code === "model_missing" &&
              CLAP_VARIANTS[v].files.every((f) => e.message.includes(f.path)),
          );
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});
