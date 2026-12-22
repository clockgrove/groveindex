import { spawn } from "node:child_process";
import { accessSync, closeSync, constants, openSync, readSync, statSync } from "node:fs";
import { delimiter, extname, join } from "node:path";
import type { DecoderStatus } from "./contract.ts";
import { ffmpegPathFor, missingPiece } from "./pieces.ts";
import { GroveIndexError } from "./errors.ts";
import { defaultModelsDir } from "./paths.ts";

import { inServer, runSandbox } from "./sandbox.ts";

export const AUDIO_RATE = 48000;
export const WINDOW_S = 10;

export const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  "wav",
  "mp3",
  "flac",
  "ogg",
  "oga",
  "opus",
  "m4a",
  "aac",
  "wma",
  "aif",
  "aiff",
  "mka",
  "caf",
]);

const INPUT_PROTOCOLS = ["-protocol_whitelist", "file,pipe"];
const AUDIO_ARGS = [
  "-nostdin",
  "-hide_banner",
  "-loglevel",
  "error",
  "-i",
  "pipe:0",
  "-map",
  "0:a:0",
  "-ac",
  "1",
  "-ar",
  "48000",
  "-c:a",
  "pcm_s16le",
  "-f",
  "wav",
  "pipe:1",
];
export const FFMPEG_ARGS = [...INPUT_PROTOCOLS, ...AUDIO_ARGS];

const fail = (message: string, options: ConstructorParameters<typeof GroveIndexError>[2] = {}) =>
  new GroveIndexError("decode_failed", message, options);

const tag = (b: Uint8Array, at: number): string =>
  String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0);

export function isWav(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && tag(bytes, 0) === "RIFF" && tag(bytes, 8) === "WAVE";
}

export function decodeWav(bytes: Uint8Array): { sampleRate: number; channels: Float32Array[] } {
  if (!isWav(bytes)) throw fail("The bytes are not a RIFF/WAVE file.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let format: { tag: number; channels: number; rate: number; bits: number } | undefined;
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const id = tag(bytes, pos);
    const size = view.getUint32(pos + 4, true);
    const body = pos + 8;
    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.length) throw fail("The WAV fmt chunk is truncated.");
      let fmtTag = view.getUint16(body, true);
      if (fmtTag === 0xfffe) {
        if (size < 26 || body + 26 > bytes.length) {
          throw fail("The WAV extensible fmt chunk is truncated.");
        }
        fmtTag = view.getUint16(body + 24, true);
      }
      format = {
        tag: fmtTag,
        channels: view.getUint16(body + 2, true),
        rate: view.getUint32(body + 4, true),
        bits: view.getUint16(body + 14, true),
      };
    } else if (id === "data") {
      if (!format) throw fail("The WAV data chunk comes before its fmt chunk.");
      const toEnd = size === 0 || size === 0xffffffff || body + size > bytes.length;
      const end = toEnd ? bytes.length : body + size;
      return readSamples(view, body, end, format);
    }
    pos = body + size + (size % 2);
  }
  throw fail("The WAV file has no data chunk.");
}

function readSamples(
  view: DataView,
  start: number,
  end: number,
  f: { tag: number; channels: number; rate: number; bits: number },
): { sampleRate: number; channels: Float32Array[] } {
  const isFloat = f.tag === 3;
  if (f.tag !== 1 && !isFloat) throw fail(`Unsupported WAV format tag ${f.tag}.`);
  const ok = isFloat ? f.bits === 32 || f.bits === 64 : [8, 16, 24, 32].includes(f.bits);
  if (!ok) throw fail(`Unsupported WAV sample size of ${f.bits} bits.`);
  if (f.channels < 1 || f.rate < 1) throw fail("The WAV file has no channels or no sample rate.");
  const width = f.bits / 8;
  const frames = Math.floor((end - start) / (width * f.channels));
  const channels = Array.from({ length: f.channels }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < f.channels; c++) {
      const at = start + (i * f.channels + c) * width;
      let v: number;
      if (isFloat) v = f.bits === 32 ? view.getFloat32(at, true) : view.getFloat64(at, true);
      else if (f.bits === 8) v = (view.getUint8(at) - 128) / 128;
      else if (f.bits === 16) v = view.getInt16(at, true) / 32768;
      else if (f.bits === 24) {
        const u = view.getUint8(at) | (view.getUint8(at + 1) << 8) | (view.getUint8(at + 2) << 16);
        v = (u & 0x800000 ? u - 0x1000000 : u) / 0x800000;
      } else v = view.getInt32(at, true) / 2147483648;
      (channels[c] as Float32Array)[i] = v;
    }
  }
  return { sampleRate: f.rate, channels };
}

export function encodeWav(samples: Float32Array, sampleRate = AUDIO_RATE): Uint8Array {
  const out = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(out.buffer);
  const text = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i);
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVE");
  text(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-32768, Math.min(32767, Math.round((samples[i] as number) * 32768)));
    view.setInt16(44 + i * 2, s, true);
  }
  return out;
}

export function toMono48k(decoded: { sampleRate: number; channels: Float32Array[] }): Float32Array {
  const { sampleRate, channels } = decoded;
  const n = channels[0]?.length ?? 0;
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (const c of channels) sum += c[i] as number;
    mono[i] = sum / channels.length;
  }
  if (sampleRate === AUDIO_RATE) return mono;
  const length = Math.floor((n * AUDIO_RATE) / sampleRate);
  const out = new Float32Array(length);
  const step = sampleRate / AUDIO_RATE;
  for (let i = 0; i < length; i++) {
    const at = i * step;
    const i0 = Math.floor(at);
    const frac = at - i0;
    const a = mono[i0] as number;
    const b = mono[Math.min(i0 + 1, n - 1)] as number;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function audioWindows(
  samples: Float32Array,
  rate = AUDIO_RATE,
  windowS = WINDOW_S,
): { startS: number; endS: number; samples: Float32Array }[] {
  const size = Math.round(rate * windowS);
  const windows: { startS: number; endS: number; samples: Float32Array }[] = [];
  for (let at = 0; at < samples.length; at += size) {
    const end = Math.min(at + size, samples.length);
    windows.push({ startS: at / rate, endS: end / rate, samples: samples.subarray(at, end) });
  }
  return windows;
}

const SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);
const isScript = (path: string): boolean => SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());

/** The command and leading arguments that run `ffmpeg`: a `.js`, `.mjs` or `.cjs` path runs under this Node. */
export function ffmpegCommand(ffmpeg: string): { command: string; args: string[] } {
  return isScript(ffmpeg)
    ? { command: process.execPath, args: [ffmpeg] }
    : { command: ffmpeg, args: [] };
}

const isExecutable = (path: string): boolean => {
  try {
    if (inServer() || !isScript(path)) accessSync(path, constants.X_OK);
    if (!statSync(path).isFile()) return false;
    if (!inServer()) return true;
    // The Linux sandbox mounts the binary and libraries, but no script interpreter.
    const fd = openSync(path, "r");
    try {
      const magic = Buffer.alloc(4);
      return readSync(fd, magic) === magic.length && magic.toString("latin1") === "\x7fELF";
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
};

/** An FFmpeg: the named one, else the first on PATH, else the build `gidx setup` installed in the models folder. */
export function resolveFfmpeg(
  o: { ffmpeg?: string; env?: NodeJS.ProcessEnv; modelsDir?: string } = {},
): string | null {
  const env = o.env ?? process.env;
  const named = o.ffmpeg ?? (env.GROVEINDEX_FFMPEG ? env.GROVEINDEX_FFMPEG : undefined);
  if (named !== undefined) return isExecutable(named) ? named : null;
  // Windows starts only a real executable, so an extensionless `ffmpeg` (a shell script) is not one.
  const name = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  const installed = ffmpegPathFor(o.modelsDir ?? defaultModelsDir(env));
  return isExecutable(installed) ? installed : null;
}

/** The audio decoders this FFmpeg lookup finds: WAV, built in, and FFmpeg, found or not. */
export function audioDecoders(
  o: { ffmpeg?: string; env?: NodeJS.ProcessEnv; modelsDir?: string } = {},
): DecoderStatus[] {
  const ffmpeg = resolveFfmpeg(o);
  return [
    { name: "wav", found: true, formats: "WAV" },
    {
      name: "ffmpeg",
      found: ffmpeg !== null,
      ...(ffmpeg !== null && { path: ffmpeg }),
      formats: "video and every audio format but WAV",
    },
  ];
}

const STDERR_KEEP = 4096;
const STDERR_CAP = 16 * 1024 * 1024;

export interface FfmpegRun {
  code: number | null;
  stdout: Uint8Array;
  stderr: string;
}

/** Runs FFmpeg with `args` (no shell), feeding `stdin` when given; resolves with its exit code and output, rejects with `decode_failed` when it cannot start or times out. */
export function runFfmpeg(
  ffmpeg: string,
  options: string[],
  o: { stdin?: Uint8Array; timeoutMs?: number; input?: Uint8Array; outputDir?: string } = {},
): Promise<FfmpegRun> {
  const args = [...INPUT_PROTOCOLS, ...options];
  if (inServer()) return runSandbox(ffmpeg, args, o);
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (error: GroveIndexError | null, value?: FfmpegRun) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value as FfmpegRun);
    };
    const cmd = ffmpegCommand(ffmpeg);
    const child = spawn(cmd.command, [...cmd.args, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      env: {},
    });
    const timer = setTimeout(
      () => {
        timedOut = true;
        child.kill("SIGKILL");
      },
      o.timeoutMs ?? 10 * 60 * 1000,
    );
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => {
      stderr = (stderr + c.toString("utf8")).slice(-STDERR_CAP);
    });
    child.stdin.on("error", () => {});
    child.on("error", (cause) =>
      finish(
        fail(`FFmpeg could not be started: ${cause.message}`, {
          details: {
            ffmpeg,
            exitCode: null,
            started: false,
            stderr: stderr.slice(-STDERR_KEEP),
          },
          cause,
        }),
      ),
    );
    child.on("close", (code) => {
      if (timedOut) {
        const tail = stderr.slice(-STDERR_KEEP);
        return finish(
          fail(`FFmpeg timed out: ${tail.trim()}`, {
            details: { ffmpeg, exitCode: code, stderr: tail },
          }),
        );
      }
      finish(null, { code, stdout: new Uint8Array(Buffer.concat(out)), stderr });
    });
    child.stdin.end(o.stdin);
  });
}

export async function decodeWithFfmpeg(
  ffmpeg: string,
  bytes: Uint8Array,
  o: { timeoutMs?: number } = {},
): Promise<Uint8Array> {
  const run = await runFfmpeg(ffmpeg, AUDIO_ARGS, { stdin: bytes, ...o });
  if (run.code === 0) return run.stdout;
  const tail = run.stderr.slice(-STDERR_KEEP);
  throw fail(`FFmpeg exited with code ${run.code}: ${tail.trim()}`, {
    details: { ffmpeg, exitCode: run.code, stderr: tail },
  });
}

export async function decodeAudio(
  bytes: Uint8Array,
  o: { ffmpeg: string | null },
): Promise<Float32Array> {
  if (isWav(bytes)) return toMono48k(decodeWav(bytes));
  if (o.ffmpeg === null) {
    const piece = missingPiece("ffmpeg");
    throw fail(`This audio is not a WAV file and FFmpeg is not installed. ${piece.fix}`, {
      hint: `${piece.fix} Or put FFmpeg on PATH or set GROVEINDEX_FFMPEG to its executable.`,
      details: { reason: "decoder_missing", decoder: "ffmpeg", ...piece.details },
    });
  }
  return toMono48k(decodeWav(await decodeWithFfmpeg(o.ffmpeg, bytes)));
}
