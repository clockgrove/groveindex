import assert from "node:assert/strict";
import { test } from "node:test";
import { type MixList, mixByScores } from "../../src/mix.ts";

const list = (kind: MixList["kind"], scores: [string, number][]): MixList => ({
  kind,
  match: { logitScale: 0, logitBias: 0, odds: 1 },
  passages: scores.map(([document, score]) => ({ document, key: document + kind, score })),
});

const text = list("text", [
  ["answer", 1],
  ["other", 0],
]);

test("weaker pictures cannot borrow the first picture's match against an answering note", () => {
  const pictures = list("pictures", [
    ["target", 0.4],
    ...Array.from({ length: 5 }, (_, i): [string, number] => ["screen" + i, 0.05]),
    ["unrelated", -1],
  ]);
  const results = mixByScores([pictures, text], []);
  assert.deepEqual(
    results.slice(0, 2).map((hit) => hit.document),
    ["target", "answer"],
  );
  assert.equal(results[2]?.score, 1.05 / 1.4 / (1 + Math.exp(-0.05)));
});

test("two partial matches in different views do not outvote a better text answer", () => {
  const words = list("text", [
    ["answer", 1],
    ["screen", 0.75],
    ["other", 0],
  ]);
  const pictures = list("pictures", [
    ["screen", -0.5],
    ["other", -1],
  ]);
  const alone = mixByScores([words], []);
  assert.equal(alone[0]?.document, "answer");
  const mixed = mixByScores([words, pictures], []);
  assert.equal(mixed[0]?.document, "answer");
  assert.equal(mixed[1]?.score, 0.75 * (1 - 1 / (1 + Math.exp(0.5))));
});

test("a strong visual match still beats the best text answer", () => {
  const pictures = list("pictures", [
    ["target", 1],
    ["other", -1],
  ]);
  assert.deepEqual(mixByScores([text, pictures], [])[0], {
    document: "target",
    key: "targetpictures",
    score: 1 / (1 + Math.exp(-1)),
  });
});

test("an uncalibrated space cannot dilute a calibrated picture beside text", () => {
  const pictures = list("pictures", [
    ["target", 0.4],
    ["other", -1],
  ]);
  const extra = { ...list("pictures", [["other", 1]]), match: undefined };
  assert.deepEqual(
    mixByScores([text, pictures, extra], [])[0],
    mixByScores([text, pictures], [])[0],
  );
});

test("picture-only rankings keep their relative scores without a text competitor", () => {
  const pictures = list("pictures", [
    ["one", 1],
    ["two", 0],
    ["three", -1],
  ]);
  assert.deepEqual(
    mixByScores([pictures], []).map((hit) => hit.score),
    [1, 0.5, 0],
  );
});
