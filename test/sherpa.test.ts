import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { encodeWav } from "../src/audio.ts";
import { loadParakeet, type SherpaEngine, sentenceSegments } from "../src/sherpa.ts";
import { loadSpeech } from "../src/speech.ts";

const wav = (seconds: number, value = 0) =>
  encodeWav(new Float32Array(Math.round(seconds * 16000)).fill(value), 16000);

async function fixtureWav(): Promise<Uint8Array> {
  const raw = await readFile(new URL("./fixtures/speech/phoebe-16k.s16le", import.meta.url));
  const pcm = new Int16Array(raw.buffer, raw.byteOffset, raw.length / 2);
  return encodeWav(
    Float32Array.from(pcm, (s) => s / 32768),
    16000,
  );
}

describe("sentenceSegments", () => {
  const span = { startS: 10, endS: 20 };

  it("splits two sentences with their own times", () => {
    const r = {
      tokens: [" Hi", ".", " Go", " on", "?"],
      timestamps: [0, 0.5, 1, 1.4, 1.8],
      durations: [0.4, 0.1, 0.3, 0.3, 0.2],
    };
    assert.deepEqual(sentenceSegments(r, span), [
      { startS: 10, endS: 10.6, text: "Hi." },
      { startS: 11, endS: 12, text: "Go on?" },
    ]);
  });

  it("makes one segment when no sentence ends", () => {
    const r = { tokens: [" a", " b"], timestamps: [1, 2], durations: [0.5, 0.5] };
    assert.deepEqual(sentenceSegments(r, span), [{ startS: 11, endS: 12.5, text: "a b" }]);
  });

  it("ends at the next token, else at the span end, without durations", () => {
    const r = { tokens: [" a", ".", " b"], timestamps: [0, 1, 2] };
    assert.deepEqual(sentenceSegments(r, span), [
      { startS: 10, endS: 12, text: "a." },
      { startS: 12, endS: 20, text: "b" },
    ]);
  });

  it("clamps into the span and never ends before it starts", () => {
    const r = { tokens: [" a", "."], timestamps: [-1, 9.5], durations: [1, 5] };
    assert.deepEqual(sentenceSegments(r, span), [{ startS: 10, endS: 20, text: "a." }]);
    assert.deepEqual(sentenceSegments({ tokens: [" x"], timestamps: [99], durations: [1] }, span), [
      { startS: 20, endS: 20, text: "x" },
    ]);
  });

  it("yields nothing for no text", () => {
    assert.deepEqual(sentenceSegments({ tokens: [" "], timestamps: [0] }, span), []);
    assert.deepEqual(sentenceSegments({ tokens: [], timestamps: [] }, span), []);
  });
});

describe("loadParakeet with a fake engine", () => {
  const dirs: string[] = [];
  async function modelsDir() {
    const { mkdir, writeFile } = await import("node:fs/promises");
    const dir = await mkdtemp(join(tmpdir(), "sherpa-"));
    dirs.push(dir);
    for (const [folder, files] of [
      [
        "parakeet-tdt-0.6b-v2",
        ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"],
      ],
      ["silero-vad", ["silero_vad.onnx"]],
    ] as const) {
      await mkdir(join(dir, folder));
      for (const f of files) await writeFile(join(dir, folder, f), "x");
    }
    return dir;
  }

  it("returns no segments and never decodes when no speech is found", async () => {
    let decoded = 0;
    const engine: SherpaEngine = {
      speechSpans: () => [],
      decode: async () => {
        decoded++;
        return { tokens: [], timestamps: [] };
      },
    };
    const t = await loadParakeet(await modelsDir(), undefined, { engine });
    assert.deepEqual(await t.transcribe(wav(2)), []);
    assert.equal(decoded, 0);
    assert.equal(t.id, "parakeet-tdt-0.6b-v2");
    assert.equal(t.detectLanguage, undefined);
  });

  it("shifts segments by their span's start and clamps to the clip", async () => {
    const engine: SherpaEngine = {
      speechSpans: () => [
        { start: 16000, samples: new Float32Array(8000) },
        { start: 48000, samples: new Float32Array(16000) },
      ],
      decode: async (s) =>
        s.length === 8000
          ? { tokens: [" Hi", "."], timestamps: [0, 0.2], durations: [0.2, 0.1] }
          : { tokens: [" Bye", "."], timestamps: [0, 0.5], durations: [0.5, 0.5] },
    };
    const t = await loadParakeet(await modelsDir(), undefined, { engine });
    assert.deepEqual(await t.transcribe(wav(3.5)), [
      { startS: 1, endS: 1.3, text: "Hi." },
      { startS: 3, endS: 3.5, text: "Bye." },
    ]);
  });

  it("refuses non-WAV audio", async () => {
    const engine: SherpaEngine = {
      speechSpans: () => [],
      decode: async () => ({ tokens: [], timestamps: [] }),
    };
    const t = await loadParakeet(await modelsDir(), undefined, { engine });
    await assert.rejects(t.transcribe(new Uint8Array([1, 2, 3])), { code: "invalid_input" });
  });

  it("refuses with model_missing when the files are absent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sherpa-"));
    dirs.push(dir);
    await assert.rejects(loadParakeet(dir), { code: "model_missing" });
  });

  it("cleans up", async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
});

describe("Parakeet on the real model", () => {
  const skip =
    !process.env.GIDX_TEST_MODELS &&
    "set GIDX_TEST_MODELS to a models folder with parakeet-tdt-0.6b-v2 and silero-vad installed";

  it("transcribes the fixture into one segment per sentence", {
    skip,
    timeout: 120000,
  }, async () => {
    const t = await loadSpeech("parakeet-tdt-0.6b-v2", process.env.GIDX_TEST_MODELS as string);
    const segments = await t.transcribe(await fixtureWav());
    assert.deepEqual(
      segments.map((s) => s.text),
      [
        "Well, I don't wish to see it any more, observed Phoebe, turning away her eyes.",
        "It is certainly very like the old portrait.",
      ],
    );
    for (const s of segments) assert.ok(0 <= s.startS && s.startS < s.endS && s.endS <= 7.435);
    const [a, b] = segments as [(typeof segments)[0], (typeof segments)[0]];
    assert.ok(a.startS >= 0.4 && a.endS <= 4.6);
    assert.ok(b.startS >= 5.0 && b.endS <= 7.435);
  });

  it("finds no transcript in silence", { skip, timeout: 120000 }, async () => {
    const t = await loadSpeech("parakeet-tdt-0.6b-v2", process.env.GIDX_TEST_MODELS as string);
    assert.deepEqual(await t.transcribe(wav(3)), []);
  });
});
