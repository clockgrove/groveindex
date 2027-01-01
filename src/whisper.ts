import { resolve } from "node:path";
import { localTransformers, modelSession } from "./device.ts";
import type { Transcriber } from "./transcriber.ts";

interface Heard {
  startS: number;
  endS?: number;
  text: string;
}
interface Engine {
  supportsLanguage(code: string): Promise<boolean>;
  detectLanguage(samples: Float32Array, forTranscription?: boolean): Promise<string | undefined>;
  transcribe(samples: Float32Array, language?: string): Promise<Heard[]>;
  exact(): boolean;
}

// GroveConvert's default engine checks for the provider inside node_modules. Keep its
// windowing, joining and CPU implementation but supply the private runtime's session.
export async function cudaWhisper(modelsDir: string, cpu: Transcriber): Promise<Transcriber> {
  const module = new URL(
    "./media/whisper.js",
    import.meta.resolve("@clockgrove/groveconvert/media"),
  );
  const { whisperTranscriber } = (await import(module.href)) as {
    whisperTranscriber: (model: Transcriber, engine: Engine) => Transcriber;
  };
  let exact = true;
  const audio = (samples: Float32Array) => ({ samples, sampleRate: 16000 });
  const session = modelSession<Omit<Engine, "exact">>(modelsDir, "whisper", async (device) => {
    if (device === "cpu")
      return {
        supportsLanguage: async () => true,
        detectLanguage: async (samples) => cpu.detectLanguage?.(audio(samples)),
        async transcribe(samples, language) {
          const result = await cpu.transcribe(audio(samples), { language });
          if (result.warnings.some((w) => w.code === "speech_may_be_missing")) exact = false;
          return result.segments;
        },
      };
    const { env, pipeline, Tensor } = await localTransformers(modelsDir);
    env.allowRemoteModels = false;
    env.allowLocalModels = true;
    env.useBrowserCache = false;
    const pipe = await pipeline("automatic-speech-recognition", resolve(modelsDir, cpu.id), {
      device,
      local_files_only: true,
      dtype: { encoder_model: "fp32", decoder_model_merged: "q8" },
    });
    const config = pipe.model.generation_config;
    if (!config) throw Error("Missing Whisper generation configuration");
    const ids = (config as { lang_to_id?: Record<string, number> }).lang_to_id;
    return {
      supportsLanguage: async (code) => !ids || Object.hasOwn(ids, `<|${code}|>`),
      async detectLanguage(samples, forTranscription) {
        if (!ids) return;
        // The first decoder step scores the language tokens. Cantonese has no transcription decoder.
        const { input_features } = await pipe.processor(samples);
        const { logits } = await pipe.model({
          input_features,
          decoder_input_ids: new Tensor(
            "int64",
            BigInt64Array.of(BigInt(config.decoder_start_token_id)),
            [1, 1],
          ),
        });
        let best: string | undefined;
        let score = -Infinity;
        for (const [token, id] of Object.entries(ids)) {
          const code = token.slice(2, -2);
          if (forTranscription && code === "yue") continue;
          if (logits.data[id] > score) {
            best = code;
            score = logits.data[id];
          }
        }
        return best;
      },
      async transcribe(samples, language) {
        const out = await pipe(samples, { return_timestamps: true, task: "transcribe", language });
        if (Array.isArray(out)) throw Error("Expected one Whisper recording");
        return (out.chunks ?? []).map(({ timestamp: [startS, endS], text }) => ({
          startS,
          endS: endS ?? undefined,
          text: text.trim(),
        }));
      },
    };
  });
  return whisperTranscriber(cpu, {
    exact: () => exact,
    supportsLanguage: (code) => session.run((engine) => engine.supportsLanguage(code)),
    detectLanguage: (samples, flag) =>
      session.run((engine) => engine.detectLanguage(samples, flag)),
    transcribe: (samples, language) =>
      session.run((engine) => engine.transcribe(samples, language)),
  });
}
