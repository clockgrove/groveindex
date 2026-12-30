import assert from "node:assert/strict";
import { test } from "node:test";
import { answered, holds, type Query, regressions, score } from "../../bench/documents/metrics.ts";
import { corpus } from "../../bench/documents/run.ts";
import type { Anchor } from "../../src/source.ts";

const docs = [
  { id: "a", format: "pdf" },
  { id: "b", format: "pptx" },
];
const a = { id: "a", anchor: { page: 1 } };
const b = { id: "b", anchor: { slide: 2 } };
const query: Query = { kind: "literal", query: "Which page?", answers: [a] };

test("document ranks collapse duplicate hits and answers, and MRR extends past ten", () => {
  const others = Array.from({ length: 9 }, (_, i) => ({ id: String(i) }));
  const report = score(
    [
      { ...query, answers: [a, { id: "a", anchor: { page: 2 } }, b] },
      { ...query, kind: "paraphrase" },
    ],
    [
      [...others, ...others, a, b],
      [...others, b, a],
    ],
    docs,
  );
  assert.deepEqual(report.byKind.literal, {
    count: 1,
    recallAt10: 0.5,
    mrr: 0.1,
    anchorAccuracy: 0,
  });
  assert.deepEqual(report.byFormat.pptx, {
    count: 1,
    recallAt10: 0,
    mrr: 1 / 11,
    anchorAccuracy: 0,
  });
  assert.deepEqual(report.byKind.paraphrase, report.byFormat.pptx);
  assert.deepEqual(report.overall, {
    count: 2,
    recallAt10: 0.25,
    mrr: (0.1 + 1 / 11) / 2,
    anchorAccuracy: 0,
  });
  assert.deepEqual(report.byFormat.pdf, { ...report.overall, recallAt10: 0.5 });
});

test("only the first hit can land on an answering document and anchor", () => {
  function accuracy(answer: Anchor, hit?: Anchor, id = "a") {
    return score(
      [{ ...query, answers: [{ id: "a", anchor: answer }] }],
      [
        [
          { id, anchor: hit },
          { id: "a", anchor: answer },
        ],
      ],
      docs,
    ).overall.anchorAccuracy;
  }
  assert.equal(accuracy(a.anchor), 0);
  assert.equal(accuracy(a.anchor, a.anchor, "b"), 0);
  assert.equal(accuracy(a.anchor, { page: 2 }), 0);
  assert.equal(accuracy(a.anchor, { page: 1, bbox: [0, 1, 2, 3] }), 1);
  assert.equal(accuracy(b.anchor, b.anchor), 1);
  assert.equal(accuracy(b.anchor, { page: 2 }), 0);
  assert.equal(accuracy({ section: ["Guide", "Intro"] }, { section: ["Intro"] }), 0);
  assert.equal(accuracy({ section: ["Guide", "Intro"] }, { section: ["Guide", "Intro"] }), 1);
  const answer = { sheet: "North", range: "Z3:AA6" };
  assert.equal(accuracy(answer, { sheet: "North", range: "AA6:AC8" }), 1);
  assert.equal(accuracy(answer, { sheet: "South", range: "AA6" }), 0);
  assert.equal(accuracy(answer, { sheet: "North", range: "AB4" }), 0);
  assert.equal(accuracy(answer, { sheet: "North", range: "Z7" }), 0);
});

test("bars require each measured slice to hold even when the overall result holds", () => {
  const bars = score([query], [[a]], docs);
  const actual = structuredClone(bars);
  assert.deepEqual(regressions(actual, bars), []);
  actual.byFormat = {};
  actual.byKind.literal = { ...bars.overall, anchorAccuracy: 0 };
  assert.deepEqual(regressions(actual, bars), [
    "byKind.literal.anchorAccuracy: 0 below 1",
    "byFormat.pdf: query count changed",
  ]);
});

test("a text answers when it holds every quote, whatever its punctuation and Markdown", () => {
  assert.ok(holds(["| Total | **2,200** |"], ["Total 2200"]));
  assert.ok(holds(["first part", "second part"], ["First part", "second"]));
  assert.ok(!holds(["first part"], ["first part", "second"]));
});

test("answered splits the questions by document and counts the right document's text only", () => {
  const ask = (id: string) => ({ ...query, answers: [{ ...a, id, quotes: ["yes"] }] });
  const hit = (id: string, text: string) => ({ id, texts: [text] });
  const { choosing, reporting } = answered(
    [ask("a"), ask("a"), ask("b")],
    [[hit("a", "yes")], [hit("b", "yes"), hit("a", "yes!")], [hit("a", "yes")]],
  );
  assert.deepEqual(choosing, { count: 2, first: 0.5, firstThree: 1, characters: 3 });
  assert.deepEqual(reporting, { count: 1, first: 0, firstThree: 0, characters: 3 });
});

test("every question of the document bench quotes its answer", async () => {
  const { queries } = await corpus();
  assert.equal(queries.length, 335);
  for (const { query, answers } of queries)
    for (const { quotes } of answers) assert.ok(quotes?.length && quotes.every(Boolean), query);
});
