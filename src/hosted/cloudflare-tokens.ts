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
  return (text) => tokenizer.encode(text).ids.length;
}
