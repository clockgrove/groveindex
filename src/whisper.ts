import { modelSession } from "./device.ts";
import { resolve } from "node:path";
import { decodeWav, isWav, toMono48k } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { type ModelManifest, WHISPER_MANIFEST } from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { assertModelFiles } from "./siglip2.ts";
import type { Transcriber, TranscriptSegment } from "./transcriber.ts";

const WHISPER_RATE = 16000;

/** 48 kHz to 16 kHz: the exact mean of each group of three samples. */
export function to16k(samples: Float32Array): Float32Array {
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

/**
 * Whisper on Transformers.js (default dtypes: encoder fp32, decoder int8), remote models off. Loads on the first call.
 * A call transcribes as its `language`, else the loader's `options.language`, else names none and
 * Transformers.js assumes English. `detectLanguage` reads the model's own language token from the first 30 s.
 */
export async function loadWhisper(
  modelsDir: string,
  manifest: ModelManifest = WHISPER_MANIFEST,
  options: { platform?: { platform: string; arch: string }; language?: string } = {},
): Promise<Transcriber> {
  assertSupportedPlatform(options.platform);
  const name = resolve(await assertModelFiles(modelsDir, manifest, "speech"));
  // biome-ignore lint/suspicious/noExplicitAny: Transformers.js is loaded untyped
  const session = modelSession<any>(modelsDir, "whisper", async (device) => {
    const tjs = await import("@huggingface/transformers");
    tjs.env.allowRemoteModels = false;
    tjs.env.allowLocalModels = true;
    tjs.env.useBrowserCache = false;
    return tjs.pipeline("automatic-speech-recognition", name, {
      device,
      local_files_only: true,
      dtype: (manifest as { dtype?: Record<string, string> }).dtype ?? {
        encoder_model: "fp32",
        decoder_model_merged: "q8",
      },
    } as never);
  });

  return {
    id: manifest.id,
    revision: manifest.revision,
    async transcribe(audio, call = {}) {
      if (!isWav(audio)) {
        throw new GroveIndexError("invalid_input", "Whisper transcribes WAV audio only.", {
          hint: "Decode the clip to WAV first.",
        });
      }
      const samples = to16k(toMono48k(decodeWav(audio)));
      const duration = samples.length / WHISPER_RATE;
      const language = call.language ?? options.language;
      const out = await session.run((run) =>
        run(samples, {
          return_timestamps: true,
          chunk_length_s: 30,
          task: "transcribe",
          ...(language !== undefined && { language }),
        }),
      );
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
    async detectLanguage(audio) {
      if (!isWav(audio)) return undefined;
      const samples = to16k(toMono48k(decodeWav(audio))).subarray(0, 30 * WHISPER_RATE);
      return session.run(async (run) => {
        const gen = run.model.generation_config;
        const langs: Record<string, number> | undefined = gen?.lang_to_id;
        if (!langs || gen.is_multilingual === false) return undefined;
        const { Tensor } = await import("@huggingface/transformers");
        const { input_features } = await run.processor(samples);
        const out = await run.model({
          input_features,
          decoder_input_ids: new Tensor(
            "int64",
            BigInt64Array.from([BigInt(gen.decoder_start_token_id)]),
            [1, 1],
          ),
        });
        const vocab = out.logits.dims[2] as number;
        const logits = out.logits.data as ArrayLike<number>;
        let best: string | undefined;
        let top = Number.NEGATIVE_INFINITY;
        for (const [token, id] of Object.entries(langs)) {
          const score = logits[id] as number;
          if (id < vocab && score > top) {
            top = score;
            best = token;
          }
        }
        return best?.replace(/^<\|/, "").replace(/\|>$/, "");
      });
    },
  };
}
