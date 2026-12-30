import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import bars from "../../bench/languages/bars.json" with { type: "json" };
import { estimate, languageSet, limited, missed } from "../../bench/languages/run.ts";

const script = fileURLToPath(new URL("../../bench/languages/run.ts", import.meta.url));

for (const args of [[], ["--cloudflare", "replay"]]) {
  test(`the language bench scores each pair of languages offline ${args.join(" ")}`, () => {
    const out = execFileSync(process.execPath, [script, "--fixture", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const mrr = out.slice(0, out.indexOf("\nfirst"));
    // Keywords find the answer in the question's own language and never in the other.
    assert.match(mrr, /\| en \| en \| 1\.000 ± 0\.000 \|/);
    assert.match(mrr, /\| ja \| ja \| 1\.000 ± 0\.000 \|/);
    assert.match(mrr, /\| ja \| en \| 0\.000 ± 0\.000 \|/);
    assert.match(mrr, /\| en \| ja \| 0\.000 ± 0\.000 \|/);
  });
}

test("questions about one passage count as one observation in the error", () => {
  const values = [1, 1, 0, 0];
  const together = estimate(values, ["a", "a", "b", "b"]);
  const apart = estimate(values, ["a", "b", "c", "d"]);
  assert.equal(together.mean, 0.5);
  assert.ok(Math.abs(together.within - 1.96 * Math.sqrt(1 / 8)) < 1e-9);
  assert.ok(together.within > apart.within);
});

test("a question keeps its id in every language, whatever the order of the file", () => {
  const row = (link: string, question_number: number) => ({
    link,
    question_number,
    flores_passage: link,
    question: `${link} ${question_number}`,
  });
  const rows = [row("x", 1), row("x", 2), row("y", 1)];
  assert.deepEqual(languageSet(rows).questions, languageSet(rows.toReversed()).questions);
});

test("a limit leaves questions out only where a language has more", () => {
  const questions = ["a", "b", "c"].map((id) => ({ id, passage: id, text: id }));
  const sets = new Map([["en", { passages: new Map<string, string>(), questions }]]);
  for (const limit of [undefined, 3, 900])
    assert.deepEqual(limited(sets, limit), { sets, cut: false }, String(limit));
  const some = limited(sets, 2);
  assert.equal(some.cut, true);
  assert.deepEqual(some.sets.get("en")?.questions, questions.slice(0, 2));
});

test("a score below its bar is a miss, and so is one that is not there", () => {
  const score = (questions: string, documents: string, search: string, mean: number) => ({
    ...{ questions, documents, search },
    mrr: { mean, within: 0 },
  });
  const met = bars.flatMap(({ questions, documents, keyword, vector, both }) => [
    score(questions, documents, "keyword", keyword),
    score(questions, documents, "vector", vector),
    score(questions, documents, "both", both),
  ]);
  assert.equal(met.length, 24);
  assert.deepEqual(missed(met), []);
  const [english, ...rest] = met;
  assert.deepEqual(missed([{ ...english!, mrr: { mean: 0.8931, within: 0 } }, ...rest]), [
    "en en keyword: 0.893, bar 0.894",
  ]);
  assert.deepEqual(missed(rest), ["en en keyword: no score, bar 0.894"]);
});
