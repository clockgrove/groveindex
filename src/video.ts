/**
 * Video decoding through FFmpeg. A video is probed, then decoded to the frames that open a shot
 * (scene changes, with a fixed-rate floor so a still shot still yields frames) and to its first
 * audio stream as mono 48 kHz samples. Each frame runs from its own time to the next kept frame's.
 */
import { lstat, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeWav, runFfmpeg, toMono48k } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";

import { inServer } from "./sandbox.ts";

export const VIDEO_EXTENSIONS: ReadonlySet<string> = new Set([
  "mp4",
  "m4v",
  "mov",
  "mkv",
  "webm",
  "avi",
  "wmv",
  "mpg",
  "mpeg",
  "ts",
  "m2ts",
  "mts",
  "3gp",
  "flv",
  "ogv",
]);

/** Within the 0.3 to 0.5 range the FFmpeg manual suggests for scene-change detection. */
export const DEFAULT_SCENE_THRESHOLD = 0.4;
export const DEFAULT_FRAME_EVERY_S = 10;

/** TypeScript modules share these names with MPEG transport streams. */
export const AMBIGUOUS_VIDEO: ReadonlySet<string> = new Set(["ts", "mts"]);
/** Enough of a file's start to tell a transport stream. */
export const TRANSPORT_HEAD = 197;

/** Whether these bytes open an MPEG transport stream: a sync byte on each of its first packets. */
export function isTransportStream(head: Uint8Array): boolean {
  const packets = (at: number, size: number) => head[at] === 0x47 && head[at + size] === 0x47;
  return packets(0, 188) || packets(4, 192);
}

const STDERR_KEEP = 4096;

export interface VideoOptions {
  sceneThreshold?: number;
  frameEveryS?: number;
}

export interface DecodedVideo {
  durationS?: number;
  frames: { startS: number; endS: number; image: Uint8Array }[];
  audio?: Float32Array;
}

const fail = (message: string, details: Record<string, unknown> = {}) =>
  new GroveIndexError("decode_failed", message, { details });

/** The effective options; throws `invalid_input` unless 0 < sceneThreshold < 1 and frameEveryS is positive and finite. */
export function checkVideoOptions(o: VideoOptions = {}): {
  sceneThreshold: number;
  frameEveryS: number;
} {
  const sceneThreshold = o.sceneThreshold ?? DEFAULT_SCENE_THRESHOLD;
  const frameEveryS = o.frameEveryS ?? DEFAULT_FRAME_EVERY_S;
  if (!(sceneThreshold > 0 && sceneThreshold < 1)) {
    throw new GroveIndexError("invalid_input", "sceneThreshold must be above 0 and below 1.", {
      hint: "FFmpeg's manual suggests 0.3 to 0.5.",
      details: { sceneThreshold },
    });
  }
  if (!(Number.isFinite(frameEveryS) && frameEveryS > 0)) {
    throw new GroveIndexError(
      "invalid_input",
      "frameEveryS must be a positive number of seconds.",
      {
        details: { frameEveryS },
      },
    );
  }
  return { sceneThreshold, frameEveryS };
}

/** The `-vf` filter chain: scene changes, the first frame, and a frame at least every `frameEveryS`; each with its time shown. */
export function selectFilter(sceneThreshold: number, frameEveryS: number): string {
  return `select='gt(scene,${sceneThreshold})+isnan(prev_selected_t)+gte(t-prev_selected_t,${frameEveryS})',showinfo,scale='min(512,iw)':-2`;
}

/** The `pts_time` of each frame `showinfo` reports in FFmpeg's stderr, in order. */
export function parseShowinfo(stderr: string): number[] {
  const times: number[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.includes("Parsed_showinfo")) continue;
    const m = /\bn:\s*\d+\s.*?\bpts_time:\s*(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/i.exec(line);
    if (m) times.push(Number(m[1]));
  }
  return times;
}

/** What FFmpeg's probe output says: the duration when known, and whether there is a video (not cover art) and an audio stream. */
export function parseProbe(stderr: string): { durationS?: number; video: boolean; audio: boolean } {
  const d = /Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(stderr);
  const lines = stderr.split(/\r?\n/);
  return {
    ...(d && { durationS: Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) }),
    video: lines.some((l) => /Stream #0:\d+\S*: Video:/.test(l) && !l.includes("(attached pic)")),
    audio: lines.some((l) => /Stream #0:\d+\S*: Audio:/.test(l)),
  };
}

const tail = (s: string) => s.slice(-STDERR_KEEP);

export async function decodeVideo(
  ffmpeg: string,
  path: string,
  o: VideoOptions & { timeoutMs?: number; bytes?: Uint8Array } = {},
): Promise<DecodedVideo> {
  const { sceneThreshold, frameEveryS } = checkVideoOptions(o);
  const input = inServer() ? (o.bytes ?? (await readFile(path))) : undefined;
  const source = input ? "/input.mp4" : path;
  const run = (args: string[], outputDir?: string) =>
    runFfmpeg(ffmpeg, args, { timeoutMs: o.timeoutMs, input, outputDir });

  const probe = await run(["-nostdin", "-hide_banner", "-i", source]);
  if (!/Input #0/.test(probe.stderr)) {
    throw fail(`FFmpeg could not read the video: ${tail(probe.stderr).trim()}`, {
      ffmpeg,
      exitCode: probe.code,
      stderr: tail(probe.stderr),
    });
  }
  const info = parseProbe(probe.stderr);
  const result: DecodedVideo = {
    ...(info.durationS !== undefined && { durationS: info.durationS }),
    frames: [],
  };

  if (info.video) {
    const tmp = await mkdtemp(join(tmpdir(), "groveindex-frames-"));
    try {
      const frames = await run(
        [
          "-nostdin",
          "-hide_banner",
          "-loglevel",
          "info",
          "-i",
          source,
          "-map",
          "0:v:0",
          "-vf",
          selectFilter(sceneThreshold, frameEveryS),
          "-fps_mode",
          "vfr",
          "-f",
          "image2",
          join(input ? "/frames" : tmp, "frame-%06d.png"),
        ],
        tmp,
      );
      if (frames.code !== 0) {
        throw fail(`FFmpeg exited with code ${frames.code}: ${tail(frames.stderr).trim()}`, {
          ffmpeg,
          exitCode: frames.code,
          stderr: tail(frames.stderr),
        });
      }
      const times = parseShowinfo(frames.stderr);
      const names = (await readdir(tmp)).filter((n) => n.startsWith("frame-")).sort();
      if (names.length !== times.length) {
        throw fail(
          `FFmpeg wrote ${names.length} frames but reported ${times.length} frame times.`,
          { ffmpeg, stderr: tail(frames.stderr) },
        );
      }
      let remaining = 512 * 1024 * 1024;
      for (let i = 0; i < names.length; i++) {
        const frame = join(tmp, names[i] as string);
        if (input) {
          // The namespace is gone. Never follow a link left by a parser into the host.
          const stat = await lstat(frame);
          if (!stat.isFile() || stat.size > remaining) {
            throw fail("Invalid or oversized FFmpeg frame output.", { ffmpeg });
          }
          remaining -= stat.size;
        }
        const startS = times[i] as number;
        const next = times[i + 1];
        const endS = next ?? Math.max(startS, info.durationS ?? startS);
        result.frames.push({
          startS,
          endS,
          image: new Uint8Array(await readFile(frame)),
        });
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  if (info.audio) {
    const audio = await run([
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      source,
      "-map",
      "0:a:0",
      "-af",
      "aresample=async=1:first_pts=0",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-c:a",
      "pcm_s16le",
      "-f",
      "wav",
      "pipe:1",
    ]);
    if (audio.code !== 0) {
      throw fail(`FFmpeg exited with code ${audio.code}: ${tail(audio.stderr).trim()}`, {
        ffmpeg,
        exitCode: audio.code,
        stderr: tail(audio.stderr),
      });
    }
    result.audio = toMono48k(decodeWav(audio.stdout));
  }
  return result;
}
