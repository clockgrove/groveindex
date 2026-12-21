import { availableParallelism } from "node:os";
import { resolve } from "node:path";
import type { Tensor } from "@huggingface/transformers";
import { type Embedder, normalize } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import type { ModelManifest } from "./model-manifest.ts";
import type { PassageModel } from "./passages.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { exists, modelFolder } from "./setup.ts";
import { requireDimension } from "./siglip2.ts";

const options = {
  local_files_only: true,
  dtype: "q8" as const,
  session_options: { intraOpNumThreads: Math.min(4, availableParallelism()), interOpNumThreads: 1 },
};

async function localModel(modelsDir: string, manifest: ModelManifest) {
  assertSupportedPlatform();
  const dir = resolve(modelFolder(modelsDir, manifest));
  for (const file of manifest.files) {
    if (!(await exists(resolve(dir, file.path)))) {
      throw new GroveIndexError(
        "model_missing",
        `Missing ${manifest.id}/${file.path}. Run \`gidx setup\`.`,
      );
    }
  }
  const tjs = await import("@huggingface/transformers");
  const tokenizer = await tjs.AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  return { dir, tokenizer, tjs };
}

export async function poolText(
  hidden: Tensor,
  mask: Tensor,
  cls: boolean,
): Promise<Float32Array[]> {
  const { mean_pooling } = await import("@huggingface/transformers");
  const pooled = cls ? hidden.slice(null, 0, null) : mean_pooling(hidden, mask);
  const [rows, width] = pooled.dims as [number, number];
  const data = pooled.data as Float32Array;
  return Array.from({ length: rows }, (_, i) => normalize(data.slice(i * width, (i + 1) * width)));
}

export async function loadTextModel(
  modelsDir: string,
  manifest: ModelManifest,
): Promise<
  Embedder & {
    passageModel: PassageModel;
    embedQueries(texts: string[]): Promise<Float32Array[]>;
  }
> {
  const dimension = requireDimension(manifest);
  const { id, revision } = manifest;
  const { dir, tokenizer, tjs } = await localModel(modelsDir, manifest);
  const encoder = await tjs.AutoModel.from_pretrained(dir, options);
  const bge = id === "bge-small-en-v1.5";
  const e5 = id === "multilingual-e5-small";
  const queryPrefix = bge
    ? "Represent this sentence for searching relevant passages: "
    : e5
      ? "query: "
      : "";
  const passageModel: PassageModel = {
    window: id === "all-MiniLM-L6-v2" ? 256 : 512,
    prefix: e5 ? "passage: " : "",
    count: (text) => tokenizer.encode(text).length,
  };
  async function embed(texts: string[], query: boolean) {
    const vectors: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += 8) {
      const batch = texts.slice(start, start + 8);
      const inputs = tokenizer(batch, {
        padding: true,
        ...(query && { truncation: true, max_length: passageModel.window }),
      });
      if ((inputs.input_ids.dims[1] as number) > passageModel.window) {
        throw new GroveIndexError("invalid_input", `Passage exceeds the ${id} token window.`);
      }
      const { last_hidden_state } = await encoder(inputs);
      vectors.push(...(await poolText(last_hidden_state, inputs.attention_mask, bge)));
    }
    return vectors;
  }
  return {
    id,
    revision,
    dimension,
    passageModel,
    embedTexts: (texts) => embed(texts, false),
    embedQueries: (texts) =>
      embed(
        texts.map((text) => queryPrefix + text),
        true,
      ),
  };
}

export async function loadReranker(modelsDir: string, manifest: ModelManifest) {
  const { dir, tokenizer, tjs } = await localModel(modelsDir, manifest);
  const model = await tjs.AutoModelForSequenceClassification.from_pretrained(dir, options);
  return async (query: string, texts: string[]): Promise<number[]> => {
    if (texts.length === 0) return [];
    if (texts.length > 10)
      throw new GroveIndexError("invalid_input", "Reranking accepts at most ten hits.");
    const inputs = tokenizer(
      texts.map(() => query),
      {
        text_pair: texts,
        padding: true,
        truncation: true,
        max_length: 512,
      },
    );
    const { logits } = await model(inputs);
    return Array.from(logits.data as Float32Array);
  };
}
