import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  audioWindows,
  decodeAudio,
  decodeWav,
  encodeWav,
  isWav,
  resolveFfmpeg,
} from "../src/index.ts";
import { ffmpegPathFor } from "../src/pieces.ts";
import { serverScope } from "../src/sandbox.ts";
import {
  FFMPEG_ARGS,
  audioDecoders,
  decodeWithFfmpeg,
  runFfmpeg,
  toMono48k,
} from "../src/audio.ts";
import { heardText, ScriptedAudioEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import { FFMPEG_NAME, fakeFfmpeg } from "./helpers/ffmpeg.ts";
import { spokenWav } from "./helpers/wav.ts";

type Fmt = { tag: number; bits: number; channels?: number; rate?: number; extensible?: boolean };

function wav(
  fmt: Fmt,
  data: Uint8Array,
  o: { dataSize?: number; pad?: Uint8Array } = {},
): Uint8Array {
  const channels = fmt.channels ?? 1;
  const rate = fmt.rate ?? 48000;
  const fmtLen = fmt.extensible ? 40 : 16;
  const out = new Uint8Array(12 + 8 + fmtLen + 8 + data.length);
  const v = new DataView(out.buffer);
  const tag = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  v.setUint32(4, out.length - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  v.setUint32(16, fmtLen, true);
  v.setUint16(20, fmt.extensible ? 0xfffe : fmt.tag, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, (rate * channels * fmt.bits) / 8, true);
  v.setUint16(32, (channels * fmt.bits) / 8, true);
  v.setUint16(34, fmt.bits, true);
  if (fmt.extensible) {
    v.setUint16(36, 22, true);
    v.setUint16(38, fmt.bits, true);
    v.setUint16(44, fmt.tag, true);
  }
  const d = 20 + fmtLen;
  tag(d, "data");
  v.setUint32(d + 4, o.dataSize ?? data.length, true);
  out.set(data, d + 8);
  return out;
}

test("decodes 16-bit PCM", () => {
  const data = new Uint8Array(new Int16Array([0, 16384, -32768]).buffer);
  const d = decodeWav(wav({ tag: 1, bits: 16 }, data));
  assert.equal(d.sampleRate, 48000);
  assert.deepEqual([...(d.channels[0] as Float32Array)], [0, 0.5, -1]);
});

test("decodes 24-bit PCM, including negatives", () => {
  const data = new Uint8Array([0x00, 0x00, 0x40, 0x00, 0x00, 0xc0]);
  const d = decodeWav(wav({ tag: 1, bits: 24 }, data));
  assert.deepEqual([...(d.channels[0] as Float32Array)], [0.5, -0.5]);
});

test("decodes 8-bit unsigned PCM", () => {
  const d = decodeWav(wav({ tag: 1, bits: 8 }, new Uint8Array([128, 192, 0])));
  assert.deepEqual([...(d.channels[0] as Float32Array)], [0, 0.5, -1]);
});

test("decodes float32 and extensible float", () => {
  const data = new Uint8Array(new Float32Array([0.25, -0.5]).buffer);
  for (const extensible of [false, true]) {
    const d = decodeWav(wav({ tag: 3, bits: 32, extensible }, data));
    assert.deepEqual([...(d.channels[0] as Float32Array)], [0.25, -0.5]);
  }
});

test("mixes stereo down to mono", () => {
  const data = new Uint8Array(new Int16Array([16384, 0, -16384, -16384]).buffer);
  const d = decodeWav(wav({ tag: 1, bits: 16, channels: 2 }, data));
  assert.equal(d.channels.length, 2);
  assert.deepEqual([...toMono48k(d)], [0.25, -0.5]);
});

test("resamples 44100 to 48000 by length", () => {
  const rate = 44100;
  const out = toMono48k({ sampleRate: rate, channels: [new Float32Array(rate)] });
  assert.equal(out.length, 48000);
});

test("reads a streamed data chunk to the end of the bytes", () => {
  const data = new Uint8Array(new Int16Array([1, 2, 3]).buffer);
  const withTail = new Uint8Array([...data, 9]);
  for (const dataSize of [0xffffffff, 0, 1000]) {
    const d = decodeWav(wav({ tag: 1, bits: 16 }, withTail, { dataSize }));
    assert.equal(d.channels[0]?.length, 3);
  }
});

test("rejects non-WAV and unsupported input as decode_failed", () => {
  assert.equal(isWav(new TextEncoder().encode("hello")), false);
  assert.throws(
    () => decodeWav(new TextEncoder().encode("hello world, not wav")),
    (e: { code?: string }) => e.code === "decode_failed",
  );
  assert.throws(
    () => decodeWav(wav({ tag: 2, bits: 4 }, new Uint8Array(4))),
    (e: { code?: string }) => e.code === "decode_failed",
  );
});

test("encode then decode is exact for k/256 samples", () => {
  const samples = new Float32Array([0, 1 / 256, -3 / 256, 127 / 256, -1, 2]);
  const d = decodeWav(encodeWav(samples));
  assert.deepEqual(
    [...(d.channels[0] as Float32Array)],
    [0, 1 / 256, -3 / 256, 127 / 256, -1, 32767 / 32768],
  );
  const bytes = encodeWav(new Float32Array([1 / 256]));
  assert.equal(new DataView(bytes.buffer).getInt16(44, true), 128);
});

test("windows cover the audio in 10 s steps", () => {
  const w = audioWindows(new Float32Array(25 * 48000));
  assert.deepEqual(
    w.map((x) => [x.startS, x.endS, x.samples.length]),
    [
      [0, 10, 480000],
      [10, 20, 480000],
      [20, 25, 240000],
    ],
  );
  assert.deepEqual(audioWindows(new Float32Array(0)), []);
});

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

test("decodeWithFfmpeg runs the exact arguments and returns the decoded samples", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gi-fake-"));
  const wavPath = join(dir, "out.wav");
  writeFileSync(wavPath, encodeWav(new Float32Array([0.5, -0.5])));
  const argsPath = join(dir, "args.txt");
  const fake = await fakeFfmpeg(dir, { log: argsPath, out: wavPath });
  const decoded = await decodeAudio(new TextEncoder().encode("not a wav"), { ffmpeg: fake });
  assert.deepEqual([...decoded], [0.5, -0.5]);
  assert.deepEqual(FFMPEG_ARGS.slice(0, 2), ["-protocol_whitelist", "file,pipe"]);
  assert.deepEqual(readFileSync(argsPath, "utf8").trimEnd().split("\n"), FFMPEG_ARGS);
});

test("a failing FFmpeg is decode_failed with its stderr", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gi-fail-"));
  const fake = await fakeFfmpeg(dir, { stderr: "bad stream", exitCode: 1 });
  await assert.rejects(
    decodeWithFfmpeg(fake, new Uint8Array([1, 2, 3])),
    (e: { code?: string; message: string; details?: Record<string, unknown> }) =>
      e.code === "decode_failed" &&
      e.message.includes("bad stream") &&
      e.details?.exitCode === 1 &&
      e.details?.ffmpeg === fake,
  );
});

test("a non-WAV clip without FFmpeg names the missing decoder", async () => {
  await assert.rejects(
    decodeAudio(new Uint8Array([1, 2, 3]), { ffmpeg: null }),
    (e: { code?: string; details?: Record<string, unknown> }) =>
      e.code === "decode_failed" && e.details?.reason === "decoder_missing",
  );
});

test("the scripted classes hear a spoken WAV as its text", async () => {
  const clip = spokenWav("hello grove", { leadS: 0.01 });
  assert.equal(heardText(clip), "hello grove");
  assert.equal(heardText(spokenWav("hello grove", { channels: 2, rate: 16000 })), "hello grove");
  const embedder = new ScriptedAudioEmbedder();
  const [a, b] = await embedder.embedAudio([clip, new TextEncoder().encode("hello grove")]);
  assert.deepEqual(a, b);
  const segments = await new ScriptedTranscriber().transcribe(spokenWav("hello grove"));
  assert.deepEqual(
    segments.map((s) => s.text),
    ["hello grove"],
  );
});

test("local FFmpeg receives an explicit empty environment and the input protocol policy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gi-ffmpeg-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "environment.mjs");
  writeFileSync(script, "console.log(JSON.stringify([process.env, process.argv.slice(2)]))");
  process.env.GI_FFMPEG_SENTINEL = "parent-secret";
  t.after(() => delete process.env.GI_FFMPEG_SENTINEL);
  const result = await runFfmpeg(script, ["-i", "pipe:0"]);
  assert.equal(result.code, 0, result.stderr);
  const [env, args] = JSON.parse(Buffer.from(result.stdout).toString()) as [
    Record<string, string>,
    string[],
  ];
  assert.deepEqual(args, ["-protocol_whitelist", "file,pipe", "-i", "pipe:0"]);
  // macOS and Windows add a few variables of their own to every new process; none comes from the parent.
  assert.equal(env.GI_FFMPEG_SENTINEL, undefined, "a parent variable reached FFmpeg");
  // Windows gives every new process a PATH of its own.
  if (process.platform !== "win32") assert.equal(env.PATH, undefined, "PATH reached FFmpeg");
  if (process.platform === "linux") assert.deepEqual(env, {});
});
