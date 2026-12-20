import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./fixture.ts";
import { spokenWav } from "./wav.ts";

export interface StandInFrame {
  /** The frame's time in seconds. */
  t: number;
  /** The text written as the frame's bytes, so a scripted embedder reads it back. */
  caption: string;
}

export interface StandInVideo {
  /** The duration FFmpeg reports; `N/A` when absent. */
  durationS?: number;
  /** Whether the probe lists a video stream; frames are written only then. */
  video: boolean;
  /** Text the audio stream says, as a WAV; no audio stream when absent. */
  speech?: string;
  /** Seconds of silence before the speech. */
  leadS?: number;
  /** Whether the probe also lists cover art, which is not a video stream. */
  cover?: boolean;
  frames?: StandInFrame[];
}

export interface VideoStandIn {
  /** The path of the stand-in `ffmpeg`, a `.mjs` script. */
  ffmpeg: string;
  /** The directory holding the stand-in and its files; the caller removes it. */
  dir: string;
  /** Each FFmpeg call's arguments, in order. */
  log: () => Promise<string[][]>;
}

const SCRIPT = fileURLToPath(new URL("./ffmpeg-stand-in.mjs", import.meta.url));

/** Copies the stand-in `ffmpeg` into a fresh temp dir, configured to know `videos` by file name. */
export async function videoStandIn(videos: Record<string, StandInVideo>): Promise<VideoStandIn> {
  const dir = await tempDir("video-ffmpeg");
  const ffmpeg = join(dir, "ffmpeg.mjs");
  const logPath = join(dir, "calls.jsonl");
  await copyFile(SCRIPT, ffmpeg);
  await writeFile(logPath, "");
  const known: Record<string, unknown> = {};
  for (const [name, v] of Object.entries(videos)) {
    const { speech, leadS, ...rest } = v;
    let wav: string | undefined;
    if (speech !== undefined) {
      wav = join(dir, `${name}.wav`);
      await writeFile(wav, spokenWav(speech, leadS === undefined ? {} : { leadS }));
    }
    known[name] = { ...rest, audio: speech !== undefined, ...(wav && { wav }) };
  }
  await writeFile(`${ffmpeg}.json`, JSON.stringify({ log: logPath, videos: known }));
  return {
    ffmpeg,
    dir,
    log: async () =>
      (await readFile(logPath, "utf8"))
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as string[]),
  };
}
