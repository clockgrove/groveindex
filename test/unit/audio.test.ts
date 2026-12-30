import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { encodeWav } from "@clockgrove/groveconvert/media";
import { resolveFfmpeg } from "../../src/index.ts";
import { ffmpegPathFor } from "../../src/pieces.ts";
import { serverScope } from "../../src/sandbox.ts";
import { audioDecoders, soundOf, viewSamples } from "../../src/media.ts";
import { heardText, ScriptedAudioEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { FFMPEG_NAME } from "../helpers/ffmpeg.ts";
import { spoken, spokenWav } from "../helpers/wav.ts";

function script(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("server discovery finds the installed executable and reports its removal", (t) => {
  const modelsDir = mkdtempSync(join(tmpdir(), "gi-decoder-"));
  t.after(() => rmSync(modelsDir, { recursive: true, force: true }));
  const installed = ffmpegPathFor(modelsDir);
  mkdirSync(dirname(installed), { recursive: true });
  writeFileSync(installed, "\x7fELFfake-ffmpeg", { mode: 0o755 });
  const options = { modelsDir, env: { PATH: "" } };
  assert.equal(resolveFfmpeg(options), installed);
  serverScope(() => {
    assert.equal(resolveFfmpeg(options), installed);
    assert.equal(audioDecoders(options)[1]?.path, installed);
    rmSync(installed);
    assert.equal(resolveFfmpeg(options), null);
    assert.deepEqual(audioDecoders(options)[1], {
      name: "ffmpeg",
      found: false,
      formats: "video and every audio format but WAV",
    });
  });
});

test("server discovery skips PATH wrappers and rejects named scripts", (t) => {
  const modelsDir = mkdtempSync(join(tmpdir(), "gi-wrapper-"));
  t.after(() => rmSync(modelsDir, { recursive: true, force: true }));
  const installed = ffmpegPathFor(modelsDir);
  mkdirSync(dirname(installed), { recursive: true });
  writeFileSync(installed, "\x7fELFfake-ffmpeg", { mode: 0o755 });
  const bin = join(modelsDir, "bin");
  mkdirSync(bin);
  const wrapper = script(bin, FFMPEG_NAME, "exit 0");
  const options = { modelsDir, env: { PATH: bin } };
  assert.equal(resolveFfmpeg(options), wrapper);
  serverScope(() => {
    assert.equal(resolveFfmpeg(options), installed);
    assert.equal(resolveFfmpeg({ ...options, ffmpeg: wrapper }), null);
    assert.equal(resolveFfmpeg({ modelsDir, env: { GROVEINDEX_FFMPEG: wrapper } }), null);
  });
});

test("resolveFfmpeg prefers the option, then the variable, then PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "gi-ffmpeg-"));
  const a = script(dir, "a", "exit 0");
  const b = script(dir, "b", "exit 0");
  const pathDir = mkdtempSync(join(tmpdir(), "gi-path-"));
  const onPath = script(pathDir, FFMPEG_NAME, "exit 0");
  const env = { GROVEINDEX_FFMPEG: b, PATH: pathDir };
  assert.equal(resolveFfmpeg({ ffmpeg: a, env }), a);
  assert.equal(resolveFfmpeg({ env }), b);
  assert.equal(resolveFfmpeg({ env: { PATH: pathDir } }), onPath);
  assert.equal(resolveFfmpeg({ env: { GROVEINDEX_FFMPEG: "", PATH: pathDir } }), onPath);
  assert.equal(resolveFfmpeg({ env: { PATH: dir } }), null);
  if (process.platform === "win32") {
    const shellOnly = mkdtempSync(join(tmpdir(), "gi-path-"));
    script(shellOnly, "ffmpeg", "exit 0");
    assert.equal(resolveFfmpeg({ env: { PATH: shellOnly } }), null);
  }
  assert.equal(resolveFfmpeg({ ffmpeg: join(dir, "missing"), env }), null);
  assert.equal(
    resolveFfmpeg({ env: { GROVEINDEX_FFMPEG: join(dir, "missing"), PATH: pathDir } }),
    null,
  );
});

test("a non-WAV clip without FFmpeg names the missing decoder", async () => {
  await assert.rejects(
    soundOf(new Uint8Array([1, 2, 3]), { env: { PATH: "" }, modelsDir: "/nowhere" }),
    (e: { code?: string; details?: Record<string, unknown> }) =>
      e.code === "decode_failed" && e.details?.reason === "ffmpeg_missing",
  );
});

test("the scripted classes hear a spoken WAV as its text", async () => {
  const clip = spokenWav("hello grove", { leadS: 0.01 });
  assert.equal(await heardText(clip), "hello grove");
  const embedder = new ScriptedAudioEmbedder();
  const [a, b] = await embedder.embedAudio([clip, new TextEncoder().encode("hello grove")]);
  assert.deepEqual(a, b);
  const { segments } = await new ScriptedTranscriber().transcribe(spoken("hello grove"));
  assert.deepEqual(
    segments.map((s) => s.text),
    ["hello grove"],
  );
});

test("an audio view is read at a rate that sound has, and no further than asked", async () => {
  const wav = (sampleRate: number, seconds: number) =>
    encodeWav({ samples: new Float32Array(sampleRate * seconds), sampleRate });
  assert.equal((await viewSamples(wav(8_000, 3))).samples.length, 3 * 48_000);
  assert.equal((await viewSamples(wav(8_000, 3), 2)).samples.length, 2 * 48_000);
  await assert.rejects(viewSamples(wav(100, 3)), {
    code: "invalid_input",
    message: "An audio view has at least 4000 samples a second, not 100.",
  });
});
