import { modelSession, type Provider } from "./device.ts";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { decodeWav, isWav, toMono48k } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { type ModelManifest, PARAKEET_MANIFEST, SILERO_VAD_MANIFEST } from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { modelFolder } from "./setup.ts";
import { assertModelFiles } from "./siglip2.ts";
import type { Transcriber, TranscriptSegment } from "./transcriber.ts";
import { to16k } from "./whisper.ts";

const RATE = 16000;
const VAD_WINDOW = 512;

export interface SherpaResult {
  text?: string;
  tokens: string[];
  timestamps: number[];
  durations?: number[];
}

export interface SpeechSpan {
  /** Sample index of the span's first sample. */
  start: number;
  samples: Float32Array;
}

/** The seam over sherpa-onnx-node: cut speech spans, decode one span. Tests inject a fake. */
export interface SherpaEngine {
  speechSpans(samples: Float32Array): Promise<SpeechSpan[]> | SpeechSpan[];
  decode(samples: Float32Array): Promise<SherpaResult>;
}

/**
 * One segment per sentence of a decoded span. A sentence ends after a token ending in `.`, `?` or `!`;
 * trailing tokens form a last sentence. Times are relative to the span start and clamped into the span.
 */
export function sentenceSegments(
  r: { tokens: string[]; timestamps: number[]; durations?: number[] },
  span: { startS: number; endS: number },
): TranscriptSegment[] {
  const clamp = (s: number) => Math.min(Math.max(s, span.startS), span.endS);
  const segments: TranscriptSegment[] = [];
  const emit = (first: number, last: number) => {
    const text = r.tokens
      .slice(first, last + 1)
      .join("")
      .trim();
    if (text === "") return;
    const begin = span.startS + (r.timestamps[first] ?? 0);
    const duration = r.durations?.[last];
    const next = r.timestamps[last + 1];
    const end =
      duration !== undefined
        ? span.startS + (r.timestamps[last] ?? 0) + duration
        : next !== undefined
          ? span.startS + next
          : span.endS;
    const startS = clamp(begin);
    segments.push({ startS, endS: Math.max(startS, clamp(end)), text });
  };
  let first = 0;
  for (let i = 0; i < r.tokens.length; i++) {
    if (/[.?!]$/.test((r.tokens[i] as string).trim())) {
      emit(first, i);
      first = i + 1;
    }
  }
  if (first < r.tokens.length) emit(first, r.tokens.length - 1);
  return segments;
}

interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  flush(): void;
  isEmpty(): boolean;
  front(enableExternalBuffer: boolean): { start: number; samples: Float32Array };
  pop(): void;
}
interface SherpaStream {
  acceptWaveform(w: { samples: Float32Array; sampleRate: number }): void;
}
interface SherpaRecognizer {
  createStream(): SherpaStream;
  decodeAsync(stream: SherpaStream): Promise<SherpaResult>;
}
interface SherpaModule {
  Vad: new (config: unknown, bufferSizeInSeconds: number) => SherpaVad;
  OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaRecognizer> };
}

function sherpaProvider(device: Provider) {
  if (device === "cuda") {
    // The CPU-only Sherpa build silently accepts CUDA. Its runtime loads the EP beside itself.
    const require = createRequire(import.meta.url);
    const native = createRequire(require.resolve("sherpa-onnx-node")).resolve(
      "sherpa-onnx-linux-x64",
    );
    if (!existsSync(join(dirname(native), "libonnxruntime_providers_cuda.so"))) {
      throw new Error("Sherpa CUDA provider unavailable");
    }
  }
  return device === "dml" ? "directml" : device;
}

function sherpaEngine(modelsDir: string, parakeetDir: string, vadFile: string): SherpaEngine {
  const load = () => createRequire(import.meta.url)("sherpa-onnx-node") as SherpaModule;
  const recognizer = modelSession(modelsDir, "parakeet", async (device) => {
    return load().OfflineRecognizer.createAsync({
      featConfig: { sampleRate: RATE, featureDim: 128 },
      modelConfig: {
        provider: sherpaProvider(device),
        transducer: {
          encoder: join(parakeetDir, "encoder.int8.onnx"),
          decoder: join(parakeetDir, "decoder.int8.onnx"),
          joiner: join(parakeetDir, "joiner.int8.onnx"),
        },
        tokens: join(parakeetDir, "tokens.txt"),
        modelType: "nemo_transducer",
        numThreads: Math.min(4, availableParallelism()),
        debug: 0,
      },
      decodingMethod: "greedy_search",
    });
  });
  const detector = modelSession(modelsDir, "silero", async (device) => ({
    sherpa: load(),
    provider: sherpaProvider(device),
  }));
  return {
    async speechSpans(samples) {
      return detector.run(({ sherpa, provider }) => {
        const vad = new sherpa.Vad(
          {
            provider,
            sileroVad: {
              model: vadFile,
              threshold: 0.5,
              minSilenceDuration: 0.5,
              minSpeechDuration: 0.25,
              windowSize: VAD_WINDOW,
              maxSpeechDuration: 20,
            },
            sampleRate: RATE,
            numThreads: 1,
            debug: 0,
          },
          samples.length / RATE + 1,
        );
        const spans: SpeechSpan[] = [];
        const drain = () => {
          while (!vad.isEmpty()) {
            const f = vad.front(false);
            spans.push({ start: f.start, samples: f.samples });
            vad.pop();
          }
        };
        for (let at = 0; at < samples.length; at += VAD_WINDOW) {
          vad.acceptWaveform(samples.subarray(at, at + VAD_WINDOW));
          drain();
        }
        vad.flush();
        drain();
        return spans;
      });
    },
    async decode(samples) {
      return recognizer.run((model) => {
        const stream = model.createStream();
        stream.acceptWaveform({ samples, sampleRate: RATE });
        return model.decodeAsync(stream);
      });
    },
  };
}

/**
 * Parakeet TDT on sherpa-onnx-node: Silero VAD cuts speech spans, each span is decoded, and every
 * sentence becomes a segment. English only, so `language` is ignored and there is no `detectLanguage`.
 * The native module and models load on the first call.
 */
export async function loadParakeet(
  modelsDir: string,
  manifest: ModelManifest = PARAKEET_MANIFEST,
  options: {
    /** @internal */
    platform?: { platform: string; arch: string };
    vad?: ModelManifest;
    /** @internal */
    engine?: SherpaEngine;
  } = {},
): Promise<Transcriber> {
  assertSupportedPlatform(options.platform);
  const vad = options.vad ?? SILERO_VAD_MANIFEST;
  await assertModelFiles(modelsDir, manifest, "speech");
  await assertModelFiles(modelsDir, vad, "speech");
  const engine =
    options.engine ??
    sherpaEngine(
      modelsDir,
      modelFolder(modelsDir, manifest),
      join(modelFolder(modelsDir, vad), "silero_vad.onnx"),
    );

  return {
    id: manifest.id,
    revision: manifest.revision,
    async transcribe(audio) {
      if (!isWav(audio)) {
        throw new GroveIndexError("invalid_input", "Parakeet transcribes WAV audio only.", {
          hint: "Decode the clip to WAV first.",
        });
      }
      const samples = to16k(toMono48k(decodeWav(audio)));
      const duration = samples.length / RATE;
      const segments: TranscriptSegment[] = [];
      for (const span of await engine.speechSpans(samples)) {
        const result = await engine.decode(span.samples);
        const startS = Math.min(span.start / RATE, duration);
        const endS = Math.min((span.start + span.samples.length) / RATE, duration);
        segments.push(...sentenceSegments(result, { startS, endS }));
      }
      return segments;
    },
  };
}
