import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { Tokenizer } from "@huggingface/tokenizers";
import { GroveIndexError } from "../errors.ts";

const vocabularies = new Map([
  ["bge-small-en-v1.5", "bge"],
  ["bge-base-en-v1.5", "bge"],
  ["bge-large-en-v1.5", "bge"],
  ["bge-m3", "bge-m3"],
  ["plamo-embedding-1b", "plamo"],
  ["qwen3-embedding-0.6b", "qwen"],
  ["embeddinggemma-2", "gemma"],
]);
const tokenizers = new Map<string, Tokenizer>();

// BertNormalizer iterates UTF-16 units, missing these supplementary is_chinese_char ranges.
const supplementaryChinese = /[\u{20000}-\u{2a6df}\u{2a700}-\u{2ceaf}\u{2f800}-\u{2fa1f}]/gu;

export function cloudflareTokenCounter(model: string): (text: string) => number {
  const name = vocabularies.get(model);
  if (!name)
    throw new GroveIndexError("invalid_input", `No tokenizer for Cloudflare model ${model}`);
  let tokenizer = tokenizers.get(name);
  if (!tokenizer) {
    const file = new URL(`../tokenizers/${name}.json.gz`, import.meta.url);
    tokenizer = new Tokenizer(JSON.parse(gunzipSync(readFileSync(file)).toString("utf8")), {});
    tokenizers.set(name, tokenizer);
  }
  return (text) => {
    const input = name === "bge" ? text.replace(supplementaryChinese, " $& ") : text;
    try {
      return tokenizer.encode(input).ids.length;
    } catch (cause) {
      // The tokenizer spreads long token sequences into push, exceeding V8's argument limit.
      if (cause instanceof RangeError && cause.message === "Maximum call stack size exceeded") {
        throw new GroveIndexError("invalid_input", "Cloudflare input too long", { cause });
      }
      throw cause;
    }
  };
}

/**
 * The texts, the longest cut to one length where the request around them would hold more than `limit`
 * tokens. Jev publishes no tokenizer, so Qwen's counts for it.
 */
export function fitTexts(
  texts: string[],
  limit: number,
  request: (texts: string[]) => string,
): string[] {
  // A token is at least one byte.
  if (Buffer.byteLength(request(texts)) <= limit) return texts;
  const count = cloudflareTokenCounter("qwen3-embedding-0.6b");
  const size = (text: string) => count(JSON.stringify(text));
  const sizes = texts.map(size);
  let left = limit - count(request(texts.map(() => "")));
  let most = Number.POSITIVE_INFINITY;
  const ascending = sizes.toSorted((a, b) => a - b);
  for (const [i, tokens] of ascending.entries()) {
    const share = Math.floor(left / (ascending.length - i));
    if (tokens > share) {
      most = share;
      break;
    }
    left -= tokens;
  }
  return texts.map((text, i) => {
    let cut = text;
    for (let tokens = sizes[i]!; tokens > most && cut !== ""; tokens = size(cut)) {
      const length = Math.min(cut.length - 1, Math.floor((cut.length * most) / tokens));
      // Not between the halves of one character.
      cut = cut.slice(0, Math.max(0, length)).replace(/[\uD800-\uDBFF]$/, "");
    }
    return cut || " ";
  });
}
