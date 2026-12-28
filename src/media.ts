/**
 * Audio and video, read through GroveConvert: this module finds FFmpeg, runs it in the server's
 * sandbox, and turns what GroveConvert reads into views.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  openSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type FileHandle, lstat, open } from "node:fs/promises";
import { delimiter, extname, join } from "node:path";
import { ConvertError } from "@clockgrove/groveconvert";
import {
  type AudioSamples,
  audioChunks,
  decodeAudio,
  encodeWav,
  type FfmpegRunner,
  type MediaOptions,
  type MediaSource,
  mediaHeadBytes,
  mediaKind,
  parseCaptions,
  probeMedia,
  mediaRevision,
  videoFrames,
} from "@clockgrove/groveconvert/media";
import type { DecoderStatus } from "./contract/status.ts";
import { checkDeadline, readOptions } from "./deadline.ts";
import { GroveIndexError } from "./errors.ts";
import { identity, notOpened, openInside, ownPath } from "./inside.ts";
import { imagePixels } from "./hosted/media.ts";
import { defaultModelsDir } from "./paths.ts";
import { ffmpegPathFor, missingPiece } from "./pieces.ts";
import { inServer, neverStarted, openRegular, runSandbox, turn } from "./sandbox.ts";
import { changed, type LoadedDocument, type LoadedView, problemOf, sha256Hex } from "./source.ts";

export { mediaKind };

/** The rate audio views are kept at, which is the rate CLAP reads. */
const AUDIO_RATE = 48_000;
/** The length of an audio view. */
export const WINDOW_S = 10;
/** Within the 0.3 to 0.5 range the FFmpeg manual suggests for scene-change detection. */
export const DEFAULT_SCENE_THRESHOLD = 0.4;
export const DEFAULT_FRAME_EVERY_S = 10;

export interface FfmpegLookup {
  ffmpeg?: string;
  env?: NodeJS.ProcessEnv;
  modelsDir?: string;
}

export interface VideoOptions {
  sceneThreshold?: number;
  frameEveryS?: number;
}

const isScript = (path: string) => [".js", ".mjs", ".cjs"].includes(extname(path).toLowerCase());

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

/** Keep a broken override distinct from no override: it rules out both fallbacks. */
export function namedFfmpeg(o: FfmpegLookup) {
  const path = o.ffmpeg ?? (o.env ?? process.env).GROVEINDEX_FFMPEG;
  if (!path) return undefined;
  return {
    path,
    source: o.ffmpeg === undefined ? "GROVEINDEX_FFMPEG" : "--ffmpeg",
    executable: isExecutable(path),
  };
}

/** An FFmpeg: the named one, else the first on PATH, else the build `gidx setup` installed in the models folder. */
export function resolveFfmpeg(o: FfmpegLookup = {}): string | null {
  return resolveFfmpegWithFallback(o);
}

/** Setup can target a different platform or release from the host defaults. */
export function resolveFfmpegWithFallback(o: FfmpegLookup, pinnedPath?: string): string | null {
  const env = o.env ?? process.env;
  const named = namedFfmpeg(o);
  if (named) return named.executable ? named.path : null;
  // Windows starts only a real executable, so an extensionless `ffmpeg` (a shell script) is not one.
  const name = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (dir === "") continue;
    const candidate = join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  const installed = pinnedPath ?? ffmpegPathFor(o.modelsDir ?? defaultModelsDir(env));
  return isExecutable(installed) ? installed : null;
}

/** The audio decoders this FFmpeg lookup finds: WAV, built in, and FFmpeg, found or not. */
export function audioDecoders(o: FfmpegLookup = {}): DecoderStatus[] {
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

/** Runs FFmpeg in the parser sandbox, which sees only the input and the output folder. It starts at once: `mediaDocument` waits for its turn. */
export const sandboxRunner =
  (ffmpeg: string): FfmpegRunner =>
  async (job) => {
    const { input, outputDir, maxOutputBytes, timeoutMs, signal } = job;
    const args = job.args({ input: "/input.mp4", output: "/frames" });
    const { code, stderr } = await runSandbox(ffmpeg, [...args], {
      input: "path" in input ? input : input.bytes,
      outputDir,
      maxOutputBytes,
      timeoutMs,
      ...(signal && { signal }),
      now: true,
      // The static build setup installs crashes on a transport stream if it loads the host's gconv modules.
      // FFmpeg starts several threads for each processor, and glibc reserves 64 MiB for each thread.
      env: { GCONV_PATH: "/nonexistent", MALLOC_ARENA_MAX: "2" },
    });
    return { code, stderr };
  };

/** Runs a `.js`, `.mjs` or `.cjs` file named as FFmpeg under this Node, which Windows cannot start by itself. */
const scriptRunner =
  (script: string): FfmpegRunner =>
  ({ input, args, outputDir, timeoutMs, signal }) =>
    new Promise((resolve, reject) => {
      const path = "path" in input ? input.path : join(outputDir, ".input");
      if ("bytes" in input) writeFileSync(path, input.bytes);
      execFile(
        process.execPath,
        [script, ...args({ input: path, output: outputDir })],
        { env: {}, timeout: timeoutMs, killSignal: "SIGKILL", ...(signal && { signal }) },
        (error, _stdout, stderr) => {
          if (error && typeof error.code !== "number") reject(error);
          else resolve({ code: Number(error?.code ?? 0), stderr });
        },
      );
    });

function mediaOptions(ffmpeg: string | null): MediaOptions {
  const { signal } = readOptions();
  return {
    ...(ffmpeg !== null && {
      ffmpeg: inServer() ? sandboxRunner(ffmpeg) : isScript(ffmpeg) ? scriptRunner(ffmpeg) : ffmpeg,
    }),
    ...(signal && { signal }),
  };
}

/** What GroveConvert could not read, as GroveIndex's own error. */
export function mediaError(error: unknown): unknown {
  if (!(error instanceof ConvertError)) return error;
  const { reason } = error.details;
  const code =
    reason === "platform_unsupported" || reason === "model_missing" ? reason : "decode_failed";
  const piece =
    reason === "ffmpeg_missing"
      ? missingPiece("ffmpeg")
      : reason === "model_missing"
        ? missingPiece("speech")
        : undefined;
  return new GroveIndexError(code, piece ? `${error.message} ${piece.fix}` : error.message, {
    ...(piece && { hint: piece.fix }),
    details: {
      ...error.details,
      ...piece?.details,
      // An FFmpeg or model that cannot run says nothing about the file.
      ...(error.code === "unavailable" && { started: false }),
    },
    cause: error,
  });
}

/** Runs one of GroveConvert's media functions with its errors as GroveIndex's own. */
export async function reading<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw mediaError(error);
  }
}

/** Whether a file is audio or video. It is opened only when its name could mean either media or text. */
export async function mediaOf(
  path: string,
  opened: () => Promise<FileHandle> = () => open(path, "r"),
): Promise<"audio" | "video" | undefined> {
  let file: FileHandle | undefined;
  try {
    return await mediaIn(path, async () => (file = await opened()));
  } finally {
    await file?.close();
  }
}

/** As `mediaOf`, from a file the caller closes. What is read from it next starts where it did. */
export async function mediaIn(
  path: string,
  opened: () => Promise<FileHandle>,
): Promise<"audio" | "video" | undefined> {
  const kind = mediaKind(path);
  if (kind !== "unsure") return kind;
  const head = new Uint8Array(mediaHeadBytes);
  const { bytesRead } = await (await opened()).read(head, 0, head.length, 0);
  return mediaKind(path, head.subarray(0, bytesRead));
}

/** The lowest rate read of an audio view: a telephone's is 8,000. */
const LOWEST_RATE = 4_000;

/** The samples of an audio view, which holds a WAV, or of its first `maxS` seconds. */
export const viewSamples = (wav: Uint8Array, maxS?: number): Promise<AudioSamples> =>
  reading(async () => {
    const { audio } = await probeMedia({ bytes: wav });
    if (audio && audio.sampleRate < LOWEST_RATE)
      throw new GroveIndexError(
        "invalid_input",
        `An audio view has at least ${LOWEST_RATE} samples a second, not ${audio.sampleRate}.`,
      );
    return decodeAudio(
      { bytes: wav },
      { sampleRate: AUDIO_RATE, ...(maxS !== undefined && { maxS }) },
    );
  }).catch((error) => {
    if (!(error instanceof GroveIndexError) || error.details.reason !== "ffmpeg_missing")
      throw error;
    throw new GroveIndexError("invalid_input", "An audio view must hold a WAV.", {
      hint: "Index the file through a folder, a feed or `gidx put`, which decode it, or send WAV.",
      cause: error,
    });
  });

/**
 * The sound of an audio or video file, or of its first `maxS` seconds, as an audio view holds it. It
 * takes no turn in a server: a search waits for it, and FFmpeg needs about 12 MiB for sound alone.
 */
export const soundOf = (
  bytes: Uint8Array,
  lookup: FfmpegLookup = {},
  maxS?: number,
): Promise<Uint8Array> =>
  reading(async () =>
    encodeWav(
      await decodeAudio(
        { bytes },
        {
          ...mediaOptions(resolveFfmpeg(lookup)),
          sampleRate: AUDIO_RATE,
          ...(maxS !== undefined && { maxS }),
        },
      ),
    ),
  );

/** The cues of a WebVTT or SubRip text, whose kind is read from it when `type` is absent. */
export const captionsOf = async (text: string, type?: "vtt" | "srt") =>
  (await parseCaptions(text, type && { type })).segments;

const TOO_LARGE =
  "The recording takes more room to decode than the limit of 512 MiB. If its channels or sample rate change midway, only about 90 minutes fit: convert it to one format first.";

/** Runs work on a recording, which is opened for that work alone. */
type Use = <T>(work: (source: MediaSource) => Promise<T>) => Promise<T>;

/** A recording by its path: the folder it must lie in, and its `identity` where it was listed. */
interface RecordingFile {
  path: string;
  within?: string;
  listed?: string;
}

/**
 * Opens a recording for each piece of work on it, and fails with `changed` when it isn't the file it
 * was at first: another one, one with another size or time, a link, or one outside `within`.
 */
function recording({ path, within, listed }: RecordingFile): Use {
  let first = listed;
  return async (work) => {
    const file = await (within === undefined
      ? openRegular(path)
      : openInside(path, [within])
    ).catch((cause) => {
      throw notOpened(cause);
    });
    try {
      const now = identity(await file.stat());
      first ??= now;
      if (now !== first) throw changed();
      const own = inServer() ? ownPath(file) : undefined;
      // An FFmpeg outside the sandbox is given the path itself.
      const [done] = await Promise.allSettled([work({ path: own ?? path })]);
      readOptions().signal?.throwIfAborted();
      const after = await lstat(path).catch(() => undefined);
      if (!after || identity(after) !== first) throw changed();
      if (done.status === "rejected") throw done.reason;
      return done.value;
    } finally {
      await file.close();
    }
  };
}

/** One window of sound or one kept frame, decoded. */
interface Decoded {
  startS: number;
  endS: number;
  bytes: Uint8Array;
}

/** How much of a recording is decoded at once, in seconds: FFmpeg's output stays within the sandbox's limit. */
const PART_S = 1800;
/** The most frames kept to be read again, in bytes. */
const KEPT_FRAMES = 128 * 1024 * 1024;

/**
 * One stream of a recording, decoded a part at a time. Parts are held up to `keep` bytes and the
 * latest whatever its size; one that was dropped is decoded again when it is asked for.
 */
class Parts {
  /** With its size, 0 until it is decoded. */
  private readonly held = new Map<number, { part: Promise<Decoded[]>; size: number }>();
  private readonly decode: (part: number) => Promise<Decoded[]>;
  private readonly keep: number;

  constructor(decode: (part: number) => Promise<Decoded[]>, keep = 0) {
    this.decode = decode;
    this.keep = keep;
  }

  at(n: number): Promise<Decoded[]> {
    const known = this.held.get(n);
    if (known) return known.part;
    let size = [...this.held.values()].reduce((sum, { size }) => sum + size, 0);
    for (const [key, old] of this.held) {
      if (size <= this.keep) break;
      this.held.delete(key);
      size -= old.size;
    }
    const entry = { part: this.decode(n), size: 0 };
    this.held.set(n, entry);
    // One that failed stays too, so that not each of its views tries again.
    entry.part.then(
      (part) => {
        entry.size = part.reduce((sum, { bytes }) => sum + bytes.length, 0);
      },
      () => {},
    );
    return entry.part;
  }
}

/** The views of one stream, each hashed as its part is decoded. */
async function streamViews(
  name: "f" | "w",
  parts: Parts,
  ended: () => boolean,
): Promise<LoadedView[]> {
  const views: LoadedView[] = [];
  for (let n = 0; !ended(); n++) {
    checkDeadline();
    for (const [i, { startS, endS, bytes }] of (await parts.at(n)).entries()) {
      const pixels = name === "f" ? imagePixels(bytes) : undefined;
      const view = `${name}${views.length}`;
      views.push({
        view,
        kind: name === "f" ? "image" : "audio",
        anchor: { startS, endS },
        sha256: sha256Hex(bytes),
        ...(pixels !== undefined && { pixels }),
        size: bytes.length,
        read: () =>
          reading(async () => {
            const again = (await parts.at(n))[i];
            if (!again) throw changed(view);
            return again.bytes;
          }),
      });
    }
  }
  return views;
}

/** Runs one part's decoding. In a server it takes a turn, and lets others in before the next part. */
type InTurn = (work: () => Promise<Decoded[]>) => Promise<Decoded[]>;

/** The options of one part, whose FFmpeg runs share one time limit when GroveConvert needs more than one. */
function forPart(options: MediaOptions): MediaOptions {
  const { ffmpeg } = options;
  if (typeof ffmpeg !== "function") return options;
  const from = performance.now();
  return {
    ...options,
    ffmpeg: (job) =>
      ffmpeg({
        ...job,
        timeoutMs: Math.max(1, Math.ceil(job.timeoutMs - (performance.now() - from))),
      }),
  };
}

function soundViews(use: Use, options: MediaOptions, inTurn: InTurn, partS: number) {
  let ended = false;
  const parts = new Parts((n) =>
    inTurn(() =>
      use(async (source) => {
        const out: Decoded[] = [];
        const chunks = audioChunks(source, {
          ...forPart(options),
          sampleRate: AUDIO_RATE,
          chunkS: WINDOW_S,
          startS: n * partS,
          maxS: partS,
          onEnd: () => {
            ended = true;
          },
        });
        for await (const { samples, sampleRate, startS = 0 } of chunks) {
          const endS = startS + samples.length / sampleRate;
          out.push({ startS, endS, bytes: encodeWav({ samples, sampleRate }) });
        }
        return out;
      }),
    ),
  );
  return streamViews("w", parts, () => ended);
}

function frameViews(
  use: Use,
  options: MediaOptions,
  inTurn: InTurn,
  partS: number,
  { sceneThreshold, frameEveryS }: Required<VideoOptions>,
) {
  let ended = false;
  const parts = new Parts(
    (n) =>
      inTurn(() =>
        use(async (source) => {
          const out: Decoded[] = [];
          const frames = videoFrames(source, {
            ...forPart(options),
            sceneThreshold,
            everyS: frameEveryS,
            startS: n * partS,
            maxS: partS,
            onEnd: () => {
              ended = true;
            },
          });
          for await (const { startS, endS, image } of frames)
            out.push({ startS, endS, bytes: image });
          return out;
        }),
      ),
    KEPT_FRAMES,
  );
  return streamViews("f", parts, () => ended);
}

async function videoViews(
  use: Use,
  options: MediaOptions,
  inTurn: InTurn,
  partS: number,
  video: Required<VideoOptions>,
) {
  const frames = await frameViews(use, options, inTurn, partS, video);
  try {
    return [...frames, ...(await soundViews(use, options, inTurn, partS))];
  } catch (error) {
    if (error instanceof ConvertError && error.details.reason === "no_audio") return frames;
    throw error;
  }
}

/** What a media document's version says of how it is read, so it is read again when that changes. */
export function mediaVersion(
  kind: "audio" | "video",
  { sceneThreshold, frameEveryS }: Required<VideoOptions>,
  ffmpeg: string | null,
): string {
  const frames = kind === "video" ? `:scene=${sceneThreshold}:every=${frameEveryS}` : "";
  return `:media=${mediaRevision}${frames}${ffmpeg === null ? ":no-ffmpeg" : ""}`;
}

/**
 * An audio or video file as a loaded document. Audio is 10-second `audio` views `w0`, `w1`, ... A
 * video is its kept frames as image views `f0`, `f1`, ... and then its audio, all on the video's own
 * timeline. It is decoded in parts of `partS` seconds, a whole number of windows, and its views read
 * their part again in place of holding their bytes. Media that cannot be decoded has no views and says
 * why, as does media that needs FFmpeg when there is none; a decoder that cannot start throws.
 */
export async function mediaDocument(
  kind: "audio" | "video",
  source: { bytes: Uint8Array } | RecordingFile,
  options: FfmpegLookup & Required<VideoOptions>,
  partS = PART_S,
): Promise<LoadedDocument> {
  const ffmpeg = resolveFfmpeg(options);
  const read = mediaOptions(ffmpeg);
  const use: Use = "path" in source ? recording(source) : (work) => work(source);
  let file = "";
  const hash = (how: string) => sha256Hex(`${how}:${file}`);
  // What FFmpeg wrote may be in memory too, so the turn lasts until it is read and deleted.
  const inTurn: InTurn = inServer() ? turn : (work) => work();
  const bytes = new Uint8Array();
  try {
    file = await use((s) =>
      "path" in s ? fileSha256(s.path) : Promise.resolve(sha256Hex(s.bytes)),
    );
    const views = await reading(() =>
      kind === "video"
        ? videoViews(use, read, inTurn, partS, options)
        : soundViews(use, read, inTurn, partS),
    );
    return { bytes, sha256: hash(`${kind}${mediaVersion(kind, options, "")}`), views };
  } catch (error) {
    if (!(error instanceof GroveIndexError) || error.code !== "decode_failed") throw error;
    if (error.details.reason === "ffmpeg_missing")
      return { bytes, sha256: hash("no-ffmpeg"), views: [] };
    if (neverStarted(error)) throw error;
    return {
      bytes,
      sha256: hash(`undecoded:${mediaRevision}`),
      views: [],
      problem: {
        ...problemOf(error),
        ...(error.details.reason === "output limit exceeded" && { message: TOO_LARGE }),
      },
    };
  }
}

/** A file's hash, taken as it is read. */
async function fileSha256(path: string): Promise<string> {
  const { signal } = readOptions();
  const hash = createHash("sha256");
  for await (const piece of createReadStream(path, signal && { signal })) hash.update(piece);
  return hash.digest("hex");
}

/** The effective options; throws `invalid_input` unless 0 < sceneThreshold < 1 and frameEveryS is positive and finite. */
export function checkVideoOptions(o: VideoOptions = {}): Required<VideoOptions> {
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
      { details: { frameEveryS } },
    );
  }
  return { sceneThreshold, frameEveryS };
}
