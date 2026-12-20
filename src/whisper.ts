import { AUDIO_RATE, decodeWav, isWav, toMono48k } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { type ModelManifest, WHISPER_MANIFEST } from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { assertModelFiles } from "./siglip2.ts";
import type { Transcriber, TranscriptSegment } from "./transcriber.ts";

const WHISPER_RATE = 16000;

/** 48 kHz to 16 kHz: the exact mean of each group of three samples. */
export function to16k(samples: Float32Array, rate: number = AUDIO_RATE): Float32Array {
  if (rate === AUDIO_RATE) {
    const out = new Float32Array(Math.floor(samples.length / 3));
    for (let i = 0; i < out.length; i++) {
      out[i] =
        ((samples[3 * i] as number) +
          (samples[3 * i + 1] as number) +
          (samples[3 * i + 2] as number)) /
        3;
    }
    return out;
  }
  const length = Math.floor((samples.length * WHISPER_RATE) / rate);
  const out = new Float32Array(length);
  const step = rate / WHISPER_RATE;
  for (let i = 0; i < length; i++) {
    const at = i * step;
    const i0 = Math.floor(at);
    const a = samples[i0] as number;
    const b = samples[Math.min(i0 + 1, samples.length - 1)] as number;
    out[i] = a + (b - a) * (at - i0);
  }
  return out;
}

/** Whisper base on Transformers.js: encoder fp32, decoder int8, remote models off. Loads on the first call. */
export async function loadWhisper(
  modelsDir: string,
  manifest: ModelManifest = WHISPER_MANIFEST,
  options: { platform?: { platform: string; arch: string } } = {},
): Promise<Transcriber> {
  assertSupportedPlatform(options.platform);
  await assertModelFiles(modelsDir, manifest);
  // biome-ignore lint/suspicious/noExplicitAny: Transformers.js is loaded untyped
  let pipe: Promise<any> | undefined;
  const load = () => {
    pipe ??= (async () => {
      const tjs = await import("@huggingface/transformers");
      tjs.env.allowRemoteModels = false;
      tjs.env.allowLocalModels = true;
      tjs.env.localModelPath = modelsDir;
      tjs.env.useBrowserCache = false;
      return tjs.pipeline("automatic-speech-recognition", manifest.id, {
        local_files_only: true,
        dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
      } as never);
    })();
    pipe.catch(() => {
      pipe = undefined;
    });
    return pipe;
  };

  return {
    id: manifest.id,
    revision: manifest.revision,
    async transcribe(audio) {
      if (!isWav(audio)) {
        throw new GroveIndexError("invalid_input", "Whisper transcribes WAV audio only.", {
          hint: "Decode the clip to WAV first.",
        });
      }
      const samples = to16k(toMono48k(decodeWav(audio)));
      const duration = samples.length / WHISPER_RATE;
      const run = await load();
      const out = await run(samples, {
        return_timestamps: true,
        chunk_length_s: 30,
        task: "transcribe",
      });
      const chunks: { timestamp: [number, number | null]; text: string }[] = out.chunks ?? [];
      const clamp = (s: number) => Math.min(Math.max(s, 0), duration);
      const segments: TranscriptSegment[] = [];
      for (const c of chunks) {
        const text = c.text.trim();
        if (text === "") continue;
        const [start, end] = c.timestamp;
        segments.push({ startS: clamp(start), endS: clamp(end ?? duration), text });
      }
      return segments;
    },
  };
}
