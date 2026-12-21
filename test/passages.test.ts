import assert from "node:assert/strict";
import { test } from "node:test";
import { BertTokenizer } from "@huggingface/transformers";
import { convert } from "../src/canonical.ts";
import { passageInput, passages } from "../src/passages.ts";
import { viewsOf } from "../src/views.ts";

const tokenizer = new BertTokenizer(
  {
    model: {
      type: "WordPiece",
      continuing_subword_prefix: "##",
      unk_token: "[UNK]",
      vocab: { "[UNK]": 0, "[CLS]": 1, "[SEP]": 2, a: 3, "##a": 4 },
    },
    added_tokens: [],
    decoder: null,
    normalizer: null,
    pre_tokenizer: { type: "BertPreTokenizer" },
    post_processor: { type: "BertProcessing", sep: ["[SEP]", 2], cls: ["[CLS]", 1] },
  },
  {},
);
const model = { window: 32, prefix: "passage: ", count: (s: string) => tokenizer.encode(s).length };

test("every passage fits with prefix, title, headings and special tokens and keeps its page", () => {
  const first = "# Install\n\n" + "alpha beta gamma. ".repeat(30) + "\n\n";
  const second = "## macOS\n\n" + "a".repeat(80);
  assert.equal(model.count("a".repeat(80)), 82);
  const doc = convert("guide", Buffer.from(first + second), "text/markdown");
  doc.metadata.title = "Guide";
  doc.anchors = [
    { id: "a", page: 1 },
    { id: "b", page: 2 },
  ];
  doc.segments = [
    { start: 0, end: first.length, anchors: ["a"] },
    { start: first.length, end: first.length + second.length, anchors: ["b"] },
  ];
  const views = viewsOf(doc, {}, "guide", model);
  const pages = new Set<number>();
  for (const v of views) {
    assert.ok(v.text && v.context);
    const page = v.text.includes("alpha") || v.text.includes("# Install") ? 1 : 2;
    pages.add(page);
    assert.deepEqual(v.anchor, { page });
    assert.equal(v.context, page === 1 ? "Guide › Install" : "Guide › Install › macOS");
    assert.ok((page === 1 ? first : second).includes(v.text));
    assert.ok(model.count(passageInput(model, v.context, v.text)) <= model.window);
  }
  assert.equal(pages.size, 2);
  assert.equal(
    views
      .filter((v) => v.anchor && "page" in v.anchor && v.anchor.page === 2)
      .map((v) => v.text)
      .join("")
      .replace("## macOS", ""),
    "a".repeat(80),
  );
});

test("prefers paragraphs then sentences and overlaps running prose", () => {
  const source = "Intro.\n\n" + "one two three four. ".repeat(8);
  const chunks = passages(model, "Guide", [], source);
  assert.equal(chunks[0]?.text, "Intro.");
  assert.equal(chunks[1]?.text, "one two three four. ".repeat(5).trim());
  assert.equal(chunks[2]?.text, "four. " + "one two three four. ".repeat(3).trim());
});

test("splits long cues within their time anchor and bounds oversized titles", () => {
  const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n" + "word ".repeat(80) + "\n";
  const doc = convert("talk", Buffer.from(vtt), "text/vtt");
  doc.metadata.title = "long ".repeat(100);
  const views = viewsOf(doc, {}, "talk", model);
  assert.ok(views.length > 1);
  for (const [i, v] of views.entries()) {
    assert.equal(v.kind, "transcript");
    assert.equal(v.view, "t" + i);
    assert.deepEqual(v.anchor, { startS: 1, endS: 2 });
    assert.ok(v.context && v.text);
    assert.ok(model.count(passageInput(model, v.context, v.text)) <= model.window);
  }
});
