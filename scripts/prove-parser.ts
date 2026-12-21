import assert from "node:assert/strict";
import { test } from "node:test";
import {
  convertInSandbox,
  detectInSandbox,
  estimateInSandbox,
  readTextInSandbox,
} from "../src/parser.ts";
import { textPng } from "../test/helpers/documents.ts";

test("the sandbox detects, estimates and OCRs a printed image", async () => {
  const words = "Copper falcons circle northward";
  const png = await textPng(words);
  assert.equal(await detectInSandbox(png, "photo.png"), "image/png");
  assert.equal((await estimateInSandbox(png, "photo.png", "liteparse")).pages, 1);
  const result = await convertInSandbox(png, "photo.png", "liteparse");
  assert.equal(result.document.markdown.trim(), words);
});
test("the sandbox converts text", async () => {
  const result = await readTextInSandbox("a.txt", Buffer.from("hello"), "text/plain");
  assert.equal(result.markdown, "hello");
});
