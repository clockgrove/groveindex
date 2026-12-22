declare module "@clockgrove/groveconvert/media" {
  import type { Converter, Retention } from "@clockgrove/groveconvert";

  /** Media by path (never read into memory) or in memory. */
  export type MediaSource = { path: string } | { bytes: Uint8Array };

  /** One FFmpeg run. The runner decides which paths FFmpeg sees. */
  export interface FfmpegJob {
    input: MediaSource;
    /** The arguments for the paths the runner chose. `output` is a folder. */
    args(paths: { input: string; output: string }): readonly string[];
    /** Host folder that receives what FFmpeg writes to `output`. */
    outputDir: string;
    /** Most bytes FFmpeg may write to `outputDir`. */
    maxOutputBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
  }
  export interface FfmpegResult {
    code: number | null;
    stderr: string;
  }
  /** Runs FFmpeg to its end. Rejects when it cannot start, times out or is aborted, and stops it then. */
  export type FfmpegRunner = (job: FfmpegJob) => Promise<FfmpegResult>;

  /** The plain runner: fixed argv, no shell, empty environment, `file` and `pipe` protocols only. */
  export function ffmpegRunner(ffmpeg: string): FfmpegRunner;

  export interface MediaOptions {
    /** FFmpeg's path, or a runner. Neither: only WAV can be read. Never searched for. */
    ffmpeg?: string | FfmpegRunner;
    timeoutMs?: number;
    signal?: AbortSignal;
  }

  export interface MediaInfo {
    /** Read from the header, without decoding. Absent when the file does not say. */
    durationS?: number;
    /** False when guessed, as from an MP3's bit rate. */
    durationExact: boolean;
    audio?: { codec: string; sampleRate: number; channels: number };
    video?: { codec: string; width: number; height: number };
  }
  export function probeMedia(source: MediaSource, options?: MediaOptions): Promise<MediaInfo>;

  /** Mono samples from -1 to 1. */
  export interface AudioSamples {
    samples: Float32Array;
    sampleRate: number;
    /** Where the first sample sits in the recording. Default 0. */
    startS?: number;
  }
  export interface DecodeAudioOptions extends MediaOptions {
    sampleRate: number;
    maxS?: number;
    maxBytes?: number;
  }
  /** The first audio stream, whole. */
  export function decodeAudio(
    source: MediaSource,
    options: DecodeAudioOptions,
  ): Promise<AudioSamples>;
  /** The same in pieces of `chunkS` seconds, so a long recording is never held in memory. */
  export function audioChunks(
    source: MediaSource,
    options: DecodeAudioOptions & { chunkS: number },
  ): AsyncIterable<AudioSamples>;
  export function encodeWav(audio: AudioSamples): Uint8Array;

  export interface VideoFrame {
    startS: number;
    /** When the next frame starts, or the video ends. */
    endS: number;
    image: Uint8Array;
    mediaType: "image/png" | "image/jpeg";
  }
  export interface VideoFrameOptions extends MediaOptions {
    /** Scene change that opens a frame, above 0 and below 1. Default 0.4. */
    sceneThreshold?: number;
    /** A frame at least this often. Default 10. */
    everyS?: number;
    /** Default 512. */
    maxWidth?: number;
    /** Default "image/png". */
    mediaType?: VideoFrame["mediaType"];
    /** Total for all frames; links and other non-files are always refused. Default 512 MiB. */
    maxBytes?: number;
  }
  export function videoFrames(
    source: MediaSource,
    options?: VideoFrameOptions,
  ): AsyncIterable<VideoFrame>;

  /** Plain text, never Markdown. Times are on the recording's timeline. */
  export interface TranscriptSegment {
    startS: number;
    endS: number;
    text: string;
    speaker?: string;
  }
  export interface Transcript {
    segments: TranscriptSegment[];
    /** The language given or detected, such as "en". */
    language?: string;
    /** Seconds of audio transcribed. */
    audioS: number;
    warnings: { code: string; message: string }[];
  }

  /** Whole audio, or pieces in order. Pieces that touch are joined; a gap stays a gap. */
  export type AudioInput = AudioSamples | AsyncIterable<AudioSamples> | Iterable<AudioSamples>;

  export interface TranscribeOptions {
    onProgress?: (progress: { audioS: number }) => void;
    /** Skips detection. */
    language?: string;
    signal?: AbortSignal;
  }
  export interface Transcriber {
    readonly id: string;
    readonly revision: string;
    readonly paid: boolean;
    readonly leavesMachine: boolean;
    readonly retention?: Retention;
    /** Without `language`, detects it once from the lead when the model can. */
    transcribe(audio: AudioInput, options?: TranscribeOptions): Promise<Transcript>;
    detectLanguage?(
      audio: AudioInput,
      options?: { signal?: AbortSignal },
    ): Promise<string | undefined>;
    /** For a service that takes the original file, which is smaller than decoded audio. */
    transcribeFile?(source: MediaSource, options?: TranscribeOptions): Promise<Transcript>;
  }
  /** Decodes and transcribes a file, or hands it to `transcribeFile` when the transcriber has one. */
  export function transcribe(
    source: MediaSource,
    options: MediaOptions & TranscribeOptions & { transcriber: Transcriber },
  ): Promise<Transcript>;

  export type SpeechModelId = "whisper-large-v3-turbo" | "parakeet-tdt-0.6b-v2";
  export interface SpeechModel {
    id: SpeechModelId;
    revision: string;
    title: string;
    licence: string;
    /** Download size, with any helper model. */
    bytes: number;
    languages: "many" | readonly string[];
    /** Pinned files, each under `<modelsDir>/<folder>/`. */
    files: readonly {
      folder: string;
      path: string;
      sha256: string;
      bytes: number;
      urls: readonly string[];
    }[];
  }
  export const speechModels: Readonly<Record<SpeechModelId, SpeechModel>>;
  export const defaultSpeechModel: SpeechModelId;

  export interface ModelLocation {
    model?: SpeechModelId;
    modelsDir: string;
  }
  /** Whether every file is there with its pinned hash. */
  export function speechModelInstalled(where: ModelLocation): Promise<boolean>;
  /** Downloads what is missing. The only call here that opens a connection. */
  export function installSpeechModel(
    options: ModelLocation & {
      onProgress?: (p: { file: string; bytes: number; totalBytes: number }) => void;
      signal?: AbortSignal;
    },
  ): Promise<void>;

  export interface DeviceReport {
    component: "whisper" | "parakeet" | "silero";
    provider: "cuda" | "coreml" | "dml" | "cpu";
    /** False when the engine cannot confirm it used the provider. */
    verified: boolean;
    /** True when another provider failed first. */
    fallback: boolean;
  }
  export function loadTranscriber(
    options: ModelLocation & {
      device?: "auto" | "cpu";
      /** Called when a model first runs, and again if it falls back. */
      onDevice?: (report: DeviceReport) => void;
    },
  ): Promise<Transcriber>;

  /** Cues as plain text: entities decoded, speaker apart, rolling repeats removed. Throws for text that is not captions; an empty file gives no segments. */
  export function parseCaptions(
    text: string,
    options?: { type?: "vtt" | "srt" },
  ): Promise<{ segments: TranscriptSegment[]; warnings: { code: string; message: string }[] }>;

  /** A converter for audio and video: pass it in `converters` and name it. `paid`, `leavesMachine` and `retention` are the transcriber's. */
  export function transcriptionConverter(options: {
    transcriber: Transcriber;
    ffmpeg?: MediaOptions["ffmpeg"];
    language?: string;
    /** Lists a video's frames as assets, for a call with `assets: true`. */
    frames?: Omit<VideoFrameOptions, keyof MediaOptions> | false;
  }): Converter;

  export const mediaHeadBytes: number;
  export function mediaKind(
    name: string,
    head?: Uint8Array,
  ): "audio" | "video" | "unsure" | undefined;
  export const mediaRevision: string;
}
