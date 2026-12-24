import { markdownToText } from "@clockgrove/groveconvert";
import type { Anchor } from "../../src/source.ts";
import { mean, reciprocalRank } from "../metrics.ts";

export interface Query {
  kind: string;
  query: string;
  /** `quotes` are the words of the document that answer it: a text answers it when it holds them all. */
  answers: { id: string; anchor: Anchor; quotes?: string[] }[];
}

export interface Hit {
  id: string;
  anchor?: Anchor;
}

export interface Metrics {
  count: number;
  recallAt10: number;
  mrr: number;
  anchorAccuracy: number;
}

export interface Report {
  overall: Metrics;
  byKind: Record<string, Metrics>;
  byFormat: Record<string, Metrics>;
}

function cell(address: string) {
  const match = /^([A-Z]+)([1-9]\d*)$/.exec(address);
  if (!match?.[1]) throw new Error(`Invalid cell: ${address}`);
  let column = 0;
  for (const letter of match[1]) column = column * 26 + letter.charCodeAt(0) - 64;
  return { column, row: Number(match[2]) };
}

function bounds(range: string) {
  const [start = "", end = start] = range.split(":");
  return { start: cell(start), end: cell(end) };
}

export function matches(anchor: Anchor | undefined, answer: Anchor): boolean {
  if (!anchor) return false;
  if ("page" in answer) return "page" in anchor && anchor.page === answer.page;
  if ("slide" in answer) return "slide" in anchor && anchor.slide === answer.slide;
  if ("section" in answer) {
    return (
      "section" in anchor &&
      answer.section.length === anchor.section.length &&
      answer.section.every((part, i) => part === anchor.section[i])
    );
  }
  if ("sheet" in answer && "sheet" in anchor && anchor.sheet === answer.sheet) {
    const a = bounds(anchor.range);
    const b = bounds(answer.range);
    return (
      a.start.column <= b.end.column &&
      b.start.column <= a.end.column &&
      a.start.row <= b.end.row &&
      b.start.row <= a.end.row
    );
  }
  return false;
}

function measure(hits: Hit[], answers: Query["answers"]) {
  const ids = [...new Set(answers.map((a) => a.id))];
  const ranked = [...new Set(hits.map((h) => h.id))];
  const top = hits[0];
  const found = ranked.slice(0, 10).filter((id) => ids.includes(id));
  return {
    recallAt10: found.length / ids.length,
    mrr: reciprocalRank(ranked, ids),
    anchorAccuracy: Number(answers.some((a) => a.id === top?.id && matches(top.anchor, a.anchor))),
  };
}

type Scores = ReturnType<typeof measure>[];

function summarize(rows: Scores): Metrics {
  return {
    count: rows.length,
    recallAt10: mean(rows.map((r) => r.recallAt10)),
    mrr: mean(rows.map((r) => r.mrr)),
    anchorAccuracy: mean(rows.map((r) => r.anchorAccuracy)),
  };
}

export const letters = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, "");

/** Whether the texts hold every quote, whatever their punctuation, spacing and Markdown. */
export function holds(texts: string[], quotes: string[]): boolean {
  const read = texts.flatMap((text) => [letters(markdownToText(text)), letters(text)]);
  return quotes.every((quote) => read.some((text) => text.includes(letters(quote))));
}

export interface Answered {
  count: number;
  /** The share of questions whose first hit, or first three, return the text that answers. */
  first: number;
  firstThree: number;
  /** The mean characters of text the first hit returns. */
  characters: number;
}

/** What the returned texts answer, on two halves of the questions split by the answer's document. */
export function answered(queries: Query[], found: { id: string; texts: string[] }[][]) {
  const documents = [...new Set(queries.map((q) => q.answers[0]!.id))].sort();
  const halves = [0, 1].map((half): Answered => {
    const rows = queries.flatMap(({ answers }, i) => {
      if (documents.indexOf(answers[0]!.id) % 2 !== half) return [];
      const place = found[i]!.findIndex(({ id, texts }) =>
        answers.some((a) => a.id === id && a.quotes && holds(texts, a.quotes)),
      );
      return [{ place, characters: found[i]![0]?.texts.join("").length ?? 0 }];
    });
    return {
      count: rows.length,
      first: mean(rows.map((r) => Number(r.place === 0))),
      firstThree: mean(rows.map((r) => Number(r.place >= 0 && r.place < 3))),
      characters: mean(rows.map((r) => r.characters)),
    };
  });
  return { choosing: halves[0]!, reporting: halves[1]! };
}

function groups(rows: Map<string, Scores>) {
  return Object.fromEntries(Array.from(rows, ([key, scores]) => [key, summarize(scores)]));
}

/** Keep the complete ranking for every slice. Other formats still compete for the top hit. */
export function score(
  queries: Query[],
  rankings: Hit[][],
  documents: { id: string; format: string }[],
): Report {
  if (!queries.length || queries.length !== rankings.length)
    throw new Error("Expected one ranking per query");
  const formats = new Map(documents.map((d) => [d.id, d.format]));
  const kinds = new Map<string, Scores>();
  const byFormat = new Map<string, Scores>();
  const overall = queries.map(({ kind, answers }, i) => {
    const hits = rankings[i];
    if (!hits || !answers.length) throw new Error(`Missing ranking or answers at query ${i}`);
    const metrics = measure(hits, answers);
    const rows = kinds.get(kind) ?? [];
    rows.push(metrics);
    kinds.set(kind, rows);
    for (const [format, subset] of Map.groupBy(answers, (a) => formats.get(a.id))) {
      if (!format) throw new Error(`Unknown answer document at query ${i}`);
      const slice = byFormat.get(format) ?? [];
      slice.push(measure(hits, subset));
      byFormat.set(format, slice);
    }
    return metrics;
  });
  return { overall: summarize(overall), byKind: groups(kinds), byFormat: groups(byFormat) };
}

export function regressions(actual: Report, bars: Report): string[] {
  const failures: string[] = [];
  function compare(key: string, current: Metrics | undefined, floor: Metrics) {
    if (!current || current.count !== floor.count) failures.push(`${key}: query count changed`);
    if (!current) return;
    for (const metric of ["recallAt10", "mrr", "anchorAccuracy"] as const) {
      if (!(current[metric] >= floor[metric]))
        failures.push(`${key}.${metric}: ${current[metric]} below ${floor[metric]}`);
    }
  }
  compare("overall", actual.overall, bars.overall);
  for (const group of ["byKind", "byFormat"] as const) {
    for (const [key, floor] of Object.entries(bars[group]))
      compare(`${group}.${key}`, actual[group][key], floor);
  }
  return failures;
}
