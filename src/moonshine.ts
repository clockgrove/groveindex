import { decodeWav, isWav, toMono48k } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { MOONSHINE_MANIFEST, type ModelManifest } from "./model-manifest.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { assertModelFiles } from "./siglip2.ts";
import type { Transcriber, TranscriptSegment } from "./transcriber.ts";
import { to16k } from "./whisper.ts";

const MOONSHINE_RATE = 16000;

/**
 * Moonshine base on Transformers.js, remote models off. Loads on the first call.
 * Moonshine gives no timestamps, so a clip is one segment spanning its whole length.
 * It is English-only: a language option is ignored and there is no language detection.
 */
export async function loadMoonshine(
  modelsDir: string,
  manifest: ModelManifest = MOONSHINE_MANIFEST,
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
        dtype: manifest.dtype ?? { encoder_model: "fp32", decoder_model_merged: "q8" },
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
    async transcribe(audio, _options?: { language?: string }) {
      if (!isWav(audio)) {
        throw new GroveIndexError("invalid_input", "Moonshine transcribes WAV audio only.", {
          hint: "Decode the clip to WAV first.",
        });
      }
      const samples = to16k(toMono48k(decodeWav(audio)));
      const duration = samples.length / MOONSHINE_RATE;
      const run = await load();
      const out = await run(samples);
      const text = String(out?.text ?? "").trim();
      const segments: TranscriptSegment[] = [];
      if (text !== "") segments.push({ startS: 0, endS: duration, text });
      return segments;
    },
  };
}
