import assert from "node:assert/strict";
import { test } from "node:test";
import { BertTokenizer } from "@huggingface/transformers";
import { inBatches, rerankerInputs } from "../../src/text-model.ts";

const tokenizer = new BertTokenizer(
  {
    model: {
      type: "WordPiece",
      continuing_subword_prefix: "##",
      unk_token: "[UNK]",
      vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2, a: 3, "##a": 4, b: 5, "[PAD]": 6 },
    },
    added_tokens: [],
    decoder: null,
    normalizer: null,
    pre_tokenizer: { type: "BertPreTokenizer" },
    post_processor: { type: "BertProcessing", sep: ["[SEP]", 2], cls: ["[CLS]", 1] },
  },
  { pad_token: "[PAD]" },
);
test("long reranking queries preserve distinct passages and both separators", async () => {
  const inputs = await rerankerInputs(tokenizer, "a ".repeat(510), ["a ".repeat(600), "b"]);
  assert.deepEqual(inputs.input_ids.dims, [2, 512]);
  const [first, second] = inputs.input_ids.tolist();
  assert.deepEqual(first, [1n, ...Array(253).fill(3n), 2n, ...Array(256).fill(3n), 2n]);
  assert.deepEqual(second, [1n, ...Array(253).fill(3n), 2n, 5n, 2n, ...Array(255).fill(6n)]);
  assert.deepEqual(inputs.attention_mask.tolist()[1], [
    ...Array(257).fill(1n),
    ...Array(255).fill(0n),
  ]);
  assert.deepEqual(inputs.token_type_ids.tolist()[1], [
    ...Array(255).fill(0n),
    1n,
    1n,
    ...Array(255).fill(0n),
  ]);
  const short = await rerankerInputs(tokenizer, "a", ["b"]);
  assert.deepEqual(short.input_ids.tolist(), [
    tokenizer.encode("a", { text_pair: "b" }).map(BigInt),
  ]);
});

test("passages are scored ten at a time by length, and the scores keep the given order", async () => {
  const batches: number[][] = [];
  const score = inBatches(async (_, texts) => {
    batches.push(texts.map((text) => text.length));
    return texts.map((text) => text.length);
  });
  const lengths = [12, 3, 7, 1, 9, 11, 2, 8, 10, 4, 6, 5];
  assert.deepEqual(
    await score(
      "q",
      lengths.map((n) => "a".repeat(n)),
    ),
    lengths,
  );
  assert.deepEqual(batches, [
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
    [11, 12],
  ]);
  assert.deepEqual(await score("q", []), []);
});
