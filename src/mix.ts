/**
 * The mix of a words query's rankings by their scores.
 *
 * `ideal` is the sum, over the query's telling words and quoted phrases, of the best keyword score
 * any one passage reaches for that word alone; a word no passage holds counts as much as the
 * largest of the others. A passage's keyword part `k` is its keyword score over `ideal`, at most 1,
 * and the keyword ranking's first passage sets the keyword `weight`. A vector ranking's part `v`
 * runs from 1 at its first passage to 0 at its anchor, the `ANCHOR`th passage, and stays 0 below.
 * The vector rankings share the rest: pictures take the picture model's match probability for
 * their first passage, with its odds multiplied by `pictureOdds`, and text the remainder; sound
 * and a picture model without a match probability count the same as the others. A passage scores
 * `weight * k + (1 - weight) * v`. A document scores the same from the best of each part over its
 * passages, and answers at its best single passage.
 *
 * The documents within each ranking's first `ANCHOR` passages come first, scored by those
 * passages alone, so their order is the same however deep the rankings were read. The document
 * a ranking puts first is always among the first `FIRSTS`.
 */

/** A vector ranking's anchor, and how many of each ranking's passages decide the leading order. */
export const ANCHOR = 100;
/** How many leading results hold every ranking's first document. */
export const FIRSTS = 10;

/** How a picture model's cosine similarity becomes the probability that words and picture match. */
export interface MatchScale {
  /** The model's `logit_scale`, the logarithm of the factor on the cosine similarity. */
  logitScale: number;
  logitBias: number;
  /** The factor on the match odds: the model was trained with far fewer matches than a search has. */
  odds: number;
}

export interface MixPassage {
  key: string;
  document: string;
  score: number;
}

export interface MixList {
  kind: "keywords" | "text" | "pictures" | "sound";
  /** Best first. */
  passages: MixPassage[];
  /** For pictures: the model's match scale, when it has one. */
  match?: MatchScale;
}

export interface Mixed {
  document: string;
  key: string;
  score: number;
}

/** The keyword score a passage holding every word at its best would reach. */
export function idealScore(tops: number[]): number {
  const rarest = Math.max(0, ...tops);
  return tops.reduce((sum, top) => sum + (top > 0 ? top : rarest), 0);
}

/** The probability that the words match a picture at this cosine similarity. */
export function matchProbability(cosine: number, match: MatchScale): number {
  const p = 1 / (1 + Math.exp(-(Math.exp(match.logitScale) * cosine + match.logitBias)));
  return (match.odds * p) / (1 - p + match.odds * p);
}

interface Parts {
  k: number;
  text: number;
  pictures: number;
  sound: number;
  keyword: number;
}

const PARTS = ["k", "text", "pictures", "sound", "keyword"] as const;

function order(lists: MixList[], ideal: number, depth: number, skip?: Set<string>): Mixed[] {
  const cut = lists.map((l) => ({ ...l, passages: l.passages.slice(0, depth) }));
  const first = (kind: MixList["kind"]) =>
    cut.find((l) => l.kind === kind && l.passages.length > 0);
  const keywords = first("keywords");
  const part = (score: number) => (ideal > 0 ? Math.min(1, score / ideal) : 0);
  const weight = part(keywords?.passages[0]?.score ?? 0);
  const has = { text: !!first("text"), pictures: !!first("pictures"), sound: !!first("sound") };
  const pictures = first("pictures");
  const picture = !has.pictures
    ? 0
    : !has.text
      ? 1
      : pictures?.match
        ? matchProbability((pictures.passages[0] as MixPassage).score, pictures.match)
        : 0.5;
  const sound = !has.sound ? 0 : has.text || has.pictures ? 0.5 : 1;
  const passages = new Map<string, Parts & { document: string }>();
  const at = (p: MixPassage) => {
    let parts = passages.get(p.key);
    if (!parts) {
      parts = { document: p.document, k: 0, text: 0, pictures: 0, sound: 0, keyword: 0 };
      passages.set(p.key, parts);
    }
    return parts;
  };
  for (const list of cut) {
    if (list.kind === "keywords") {
      for (const p of list.passages) Object.assign(at(p), { k: part(p.score), keyword: p.score });
      continue;
    }
    const high = list.passages[0]?.score ?? 0;
    const whole = (lists[cut.indexOf(list)] as MixList).passages;
    const floor = (whole[ANCHOR - 1] ?? whole.at(-1))?.score ?? 0;
    for (const p of list.passages) {
      const v = high > floor ? Math.max(0, (p.score - floor) / (high - floor)) : 1;
      const parts = at(p);
      parts[list.kind] = Math.max(parts[list.kind], v);
    }
  }
  const vector = (x: Parts) =>
    (1 - sound) * (picture * x.pictures + (1 - picture) * x.text) + sound * x.sound;
  // A document's parts are each the best of its passages; it is shown at its best single passage.
  const whole = new Map<string, Parts>();
  const shown = new Map<string, { key: string; score: number }>();
  for (const [key, x] of passages) {
    if (skip?.has(x.document)) continue;
    const d = whole.get(x.document);
    if (!d) whole.set(x.document, { ...x });
    else for (const part of PARTS) d[part] = Math.max(d[part], x[part]);
    const score = weight * x.k + (1 - weight) * vector(x);
    const had = shown.get(x.document);
    if (!had || score > had.score) shown.set(x.document, { key, score });
  }
  const best = new Map<string, Mixed & { keyword: number; vector: number }>();
  for (const [document, x] of whole) {
    const v = vector(x);
    const key = (shown.get(document) as { key: string }).key;
    best.set(document, {
      document,
      key,
      score: weight * x.k + (1 - weight) * v,
      keyword: x.keyword,
      vector: v,
    });
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.keyword - a.keyword ||
        b.vector - a.vector ||
        (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
    )
    .map(({ document, key, score }) => ({ document, key, score }));
}

/**
 * The document a ranking puts first is among the first `FIRSTS`: one that is not takes the place
 * of the last of them that no ranking puts first, which then leads the rest.
 */
function seatFirsts(mixed: Mixed[], firsts: string[]): Mixed[] {
  const window = mixed.slice(0, FIRSTS);
  const rest = mixed.slice(FIRSTS);
  for (const first of new Set(firsts)) {
    const from = rest.findIndex((m) => m.document === first);
    const out = window.findLastIndex((m) => !firsts.includes(m.document));
    if (from < 0 || out < 0) continue;
    const [left] = window.splice(out, 1) as [Mixed];
    window.push(...rest.splice(from, 1));
    rest.unshift(left);
  }
  return [...window, ...rest];
}

/** One entry per document, best first; `tops` is each word's best keyword score alone, 0 when no passage holds it. */
export function mixByScores(lists: MixList[], tops: number[]): Mixed[] {
  const ideal = idealScore(tops);
  const leading = seatFirsts(
    order(lists, ideal, ANCHOR),
    lists.flatMap((l) => (l.passages[0] ? [l.passages[0].document] : [])),
  );
  if (lists.every((l) => l.passages.length <= ANCHOR)) return leading;
  const seen = new Set(leading.map((m) => m.document));
  return [...leading, ...order(lists, ideal, Number.POSITIVE_INFINITY, seen)];
}
