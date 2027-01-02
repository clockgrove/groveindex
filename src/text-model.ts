import { transformers } from "./onnx.ts";
import { scoreGte } from "./gte.ts";
import { type Provider, localTransformers, modelSession, SESSION_OPTIONS } from "./device.ts";
import { availableParallelism } from "node:os";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Tensor } from "@huggingface/transformers";
import { type Embedder, normalize } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import {
  GTE_RERANKER_MANIFEST,
  providerManifest,
  type ModelManifest,
  RERANKER_MANIFEST,
  TEXT_MANIFEST,
} from "./model-manifest.ts";
import type { PassageModel } from "./passages.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { assertModelFiles, requireDimension } from "./siglip2.ts";
import { type Reranker, rerankerOf } from "./rerank.ts";

const options = {
  local_files_only: true,
  dtype: "q8" as const,
  session_options: {
    ...SESSION_OPTIONS,
    intraOpNumThreads: Math.min(4, availableParallelism()),
    interOpNumThreads: 1,
  },
};

// Bekko replaces spaces with ▁ and prepends ▁. Every BPE merge must occur
// in that string. Filtering preserves the relative ranks and all vocabulary ids.
async function queryTokenizer(
  dir: string,
  query: string,
  tjs: Awaited<ReturnType<typeof transformers>>,
) {
  const [json, config] = await Promise.all(
    ["tokenizer.json", "tokenizer_config.json"].map(async (name) =>
      JSON.parse(await readFile(join(dir, name), "utf8")),
    ),
  );
  const input = "▁" + query.replaceAll(" ", "▁");
  json.model.merges = json.model.merges.filter(
    ([a, b]: [string, string]) => input.includes(a) && input.includes(a + b),
  );
  return new tjs.PreTrainedTokenizer(json, config);
}

async function localModel(
  modelsDir: string,
  manifest: ModelManifest,
  piece: "text" | "reranker",
  query?: string,
) {
  assertSupportedPlatform();
  const dir = resolve(await assertModelFiles(modelsDir, manifest, piece));
  const tjs = await localTransformers(modelsDir);
  const tokenizer =
    manifest.id === "bekko-embedding-v1-a25m" &&
    query !== undefined &&
    query.length <= 256 &&
    /^[\p{L}\p{N} ]+$/u.test(query)
      ? await queryTokenizer(dir, query, tjs)
      : await tjs.AutoTokenizer.from_pretrained(dir, { local_files_only: true });
  return { dir, tokenizer, tjs };
}

export async function poolText(
  hidden: Tensor,
  mask: Tensor,
  cls: boolean,
): Promise<Float32Array[]> {
  const { mean_pooling } = await transformers();
  const pooled = cls ? hidden.slice(null, 0, null) : mean_pooling(hidden, mask);
  const [rows, width] = pooled.dims as [number, number];
  const data = pooled.data as Float32Array;
  return Array.from({ length: rows }, (_, i) => normalize(data.slice(i * width, (i + 1) * width)));
}

/** Only for one CLI read. The passage layout matters for ranking, but no passages are cut. */
export function queryTextModel(modelsDir: string): Embedder {
  const { id, revision } = TEXT_MANIFEST;
  const embed = async (texts: string[]) => {
    const model = await textEncoder(
      modelsDir,
      TEXT_MANIFEST,
      false,
      texts.length === 1 ? texts[0] : undefined,
    );
    return model.embedQueries(texts);
  };
  return {
    id,
    revision,
    dimension: requireDimension(TEXT_MANIFEST),
    passageModel: {
      window: 256,
      count() {
        throw new Error("Cannot index with a query-only encoder");
      },
    },
    embedQueries: embed,
    embedTexts: embed,
  };
}

export async function loadTextModel(
  modelsDir: string,
  manifest: ModelManifest = TEXT_MANIFEST,
  /** With `later`, answers once the tokenizer is read: `warm` or the first text loads the weights. */
  { later = false }: { later?: boolean } = {},
): Promise<
  Embedder & {
    passageModel: PassageModel;
    embedQueries(texts: string[]): Promise<Float32Array[]>;
  }
> {
  return textEncoder(modelsDir, manifest, later);
}

async function textEncoder(
  modelsDir: string,
  manifest: ModelManifest,
  later: boolean,
  query?: string,
) {
  const dimension = requireDimension(manifest);
  const { id, revision } = manifest;
  const { dir, tokenizer, tjs } = await localModel(modelsDir, manifest, "text", query);
  let loaded = false;
  const session = modelSession(modelsDir, "text", async (device) => {
    const model = await tjs.AutoModel.from_pretrained(dir, {
      ...options,
      ...(manifest.dtype && { dtype: manifest.dtype as Record<string, "fp32"> }),
      device,
    });
    loaded = true;
    return model;
  });
  if (!later) await session.ready();
  const bge = id.startsWith("bge-");
  const e5 = id === "multilingual-e5-small";
  const queryPrefix = bge
    ? "Represent this sentence for searching relevant passages: "
    : e5
      ? "query: "
      : "";
  const passageModel: PassageModel = {
    window: bge || e5 ? 512 : 256,
    prefix: e5 ? "passage: " : "",
    count: (text) => tokenizer.encode(text).length,
    measure: { tokenizer: dir },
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
      const { last_hidden_state } = await session.run((encoder) => encoder(inputs));
      vectors.push(...(await poolText(last_hidden_state, inputs.attention_mask, bge)));
    }
    return vectors;
  }
  return {
    id,
    revision,
    dimension,
    passageModel,
    ready: () => loaded,
    warm: () => session.ready(),
    embedTexts: (texts: string[]) => embed(texts, false),
    embedQueries: (texts: string[]) =>
      embed(
        texts.map((text) => queryPrefix + text),
        true,
      ),
  };
}

export async function rerankerInputs(
  tokenizer: Awaited<ReturnType<typeof localModel>>["tokenizer"],
  query: string,
  texts: string[],
) {
  const { Tensor } = await transformers();
  // MiniLM uses [CLS] query [SEP] passage [SEP]. Keep up to 256 passage
  // tokens before spending the remaining window on a long query.
  const queryIds = tokenizer.encode(query);
  const passages = texts.map((text) => tokenizer.encode(text).slice(1));
  const longest = Math.max(...passages.map((ids) => ids.length));
  const queryWidth = Math.min(queryIds.length, 512 - Math.min(257, longest));
  const prefix = queryIds.slice(0, queryWidth - 1).concat(queryIds.slice(-1));
  const width = Math.min(512, queryWidth + longest);
  const rows = passages.map((ids) =>
    prefix.concat(ids.slice(0, Math.min(ids.length, width - queryWidth) - 1), ids.slice(-1)),
  );
  function tensor(value: (row: number[], i: number) => number) {
    const data = rows.flatMap((row) =>
      Array.from({ length: width }, (_, i) => BigInt(value(row, i))),
    );
    return new Tensor("int64", BigInt64Array.from(data), [rows.length, width]);
  }
  return {
    input_ids: tensor((row, i) => row[i] ?? tokenizer.pad_token_id),
    attention_mask: tensor((row, i) => Number(i < row.length)),
    token_type_ids: tensor((row, i) => Number(i >= queryWidth && i < row.length)),
  };
}

/** Scores ten passages at a time, those of like length together, so a short one is not padded to the longest. */
export function inBatches(score: (query: string, texts: string[]) => Promise<number[]>) {
  return async (query: string, texts: string[]): Promise<number[]> => {
    const scores = new Array<number>(texts.length);
    const order = [...texts.keys()].sort((a, b) => texts[a]!.length - texts[b]!.length);
    for (let start = 0; start < order.length; start += 10) {
      const batch = order.slice(start, start + 10);
      const found = await score(
        query,
        batch.map((i) => texts[i]!),
      );
      batch.forEach((i, row) => {
        scores[i] = found[row]!;
      });
    }
    return scores;
  };
}

export interface LoadedReranker extends Reranker {
  readonly provider: Provider;
  /** Wait for active scores and release the inference session. The next score loads it again. */
  dispose(): Promise<void>;
}

export const LOCAL_RERANK_SETTINGS = {
  documents: 10,
  passages: 3,
  headings: true,
  blend: true,
} as const;

export async function loadReranker(
  modelsDir: string,
  manifest: ModelManifest = RERANKER_MANIFEST,
  { maxTextTokens = 256, cudaOnly = false }: { maxTextTokens?: number; cudaOnly?: boolean } = {},
): Promise<LoadedReranker> {
  const gte = manifest.id === GTE_RERANKER_MANIFEST.id;
  if (gte && (!Number.isInteger(maxTextTokens) || maxTextTokens < 1 || maxTextTokens > 512))
    throw new GroveIndexError("invalid_input", "maxTextTokens must be an integer from 1 to 512.");
  const session = modelSession(
    modelsDir,
    "reranker",
    async (device) => {
      const files = providerManifest(manifest, device);
      const { dir, tokenizer, tjs } = await localModel(modelsDir, files, "reranker").catch(
        (error) => {
          if (!gte || !(error instanceof GroveIndexError) || error.code !== "model_missing")
            throw error;
          const setup = `gidx setup --reranker ${manifest.id}${device === "cpu" ? " --device cpu" : ""}`;
          throw new GroveIndexError(
            "model_missing",
            `Missing ${manifest.id} files. Run ${setup}.`,
            {
              hint: setup,
              details: { dir: error.details.dir, missing: error.details.missing, setup },
            },
          );
        },
      );
      const model = await tjs.AutoModelForSequenceClassification.from_pretrained(dir, {
        ...options,
        device,
        dtype: gte ? (device === "cuda" ? "fp16" : "fp32") : "q8",
      });
      return { model, tokenizer };
    },
    undefined,
    false,
    cudaOnly,
  );
  await session.ready();
  const score = gte
    ? (query: string, texts: string[]) =>
        session.run(({ model, tokenizer }) =>
          scoreGte(tokenizer, query, texts, maxTextTokens, async (inputs) => {
            const { logits } = await model(inputs);
            return Array.from(logits.to("float32").data as Float32Array);
          }),
        )
    : (query: string, texts: string[]) =>
        session.run(({ model, tokenizer }) =>
          inBatches(async (query, batch) => {
            const inputs = await rerankerInputs(tokenizer, query, batch);
            const { logits } = await model(inputs);
            return Array.from(logits.data as Float32Array);
          })(query, texts),
        );
  const reranker = rerankerOf(score, LOCAL_RERANK_SETTINGS);
  return Object.defineProperties(reranker, {
    provider: { get: () => session.provider },
    dispose: { value: () => session.dispose(({ model }) => model.dispose()) },
  }) as LoadedReranker;
}
