import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";

test("passages are counted with the tokenizers version that the models embed with", () => {
  const here = createRequire(import.meta.url);
  const models = createRequire(here.resolve("@huggingface/transformers"));
  assert.equal(
    here.resolve("@huggingface/tokenizers"),
    models.resolve("@huggingface/tokenizers"),
    "Update @huggingface/tokenizers and @huggingface/transformers together",
  );
});
