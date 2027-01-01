import { transformers } from "./onnx.ts";
import type { PreTrainedTokenizer } from "@huggingface/transformers";

export function gtePairs(
  tokenizer: Pick<PreTrainedTokenizer, "encode">,
  query: string,
  texts: string[],
  limit = 256,
) {
  // ModernBERT encodes [CLS] query [SEP] text [SEP], without segment ids.
  const queryIds = tokenizer.encode(query);
  const sep = queryIds.pop()!;
  const prefix = queryIds.slice(0, 8192 - limit - 2).concat(sep);
  return texts
    .map((text, index) => ({
      index,
      ids: prefix.concat(
        tokenizer.encode(text, { add_special_tokens: false }).slice(0, limit),
        sep,
      ),
    }))
    .sort((a, b) => a.ids.length - b.ids.length);
}

export async function scoreGte(
  tokenizer: PreTrainedTokenizer,
  query: string,
  texts: string[],
  limit: number,
  run: (inputs: Record<string, import("@huggingface/transformers").Tensor>) => Promise<number[]>,
) {
  const { Tensor } = await transformers();
  const pairs = gtePairs(tokenizer, query, texts, limit);
  const scores = new Array<number>(pairs.length);
  for (let start = 0; start < pairs.length; start += 16) {
    const batch = pairs.slice(start, start + 16);
    const width = batch.at(-1)!.ids.length;
    const dims = [batch.length, width];
    const ids = new BigInt64Array(batch.length * width).fill(BigInt(tokenizer.pad_token_id));
    const mask = new BigInt64Array(ids.length);
    for (const [row, pair] of batch.entries()) {
      ids.set(pair.ids.map(BigInt), row * width);
      mask.fill(1n, row * width, row * width + pair.ids.length);
    }
    const values = await run({
      input_ids: new Tensor("int64", ids, dims),
      attention_mask: new Tensor("int64", mask, dims),
    });
    batch.forEach(({ index }, row) => {
      scores[index] = values[row]!;
    });
  }
  return scores;
}
