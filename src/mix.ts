/**
 * The mix of a words query's rankings by their scores.
 *
 * `ideal` is the sum, over the query's telling words and quoted phrases, of the best keyword score
 * any one passage reaches for that word alone; a word no passage holds counts as much as the
 * largest of the others. A passage's keyword part `k` is its keyword score over `ideal`, at most 1,
 * and the keyword ranking's first passage sets the keyword `weight`. A vector ranking's part `v`
 * runs from 1 at its first passage to 0 at its anchor, the `ANCHOR`th passage, and stays 0 below;
 * parts average across spaces except for calibrated pictures beside text.
 * Pictures share the best match probability, keeping the strongest weighted visual part.
 * Text takes the complement of the highest probability. The stronger part counts. Sound,
 * and a picture model without a match probability, has no share while a text ranking has
 * passages; without text it ranks as the vectors. A passage scores
 * `weight * k + (1 - weight) * v`. A document scores the same from the best of each part over its
 * passages. It answers at its best single passage: a place in the document before the row that
 * stands for its whole text, and a text passage before a view without text where full text found
 * the words in the document's text.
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
  /** Ordinary mean similarity to unrelated pictures for this model. */
  level?: number;
}

export interface MixPassage {
  wordsOnly?: boolean;
  key: string;
  document: string;
  score: number;
  /** True for a row that stands for the whole document and no place in it: a place answers before it. */
  whole?: boolean;
  /** True for a text or transcript passage. */
  text?: boolean;
}

export interface MixList {
  kind: "keywords" | "text" | "pictures" | "sound";
  /** Rankings of one kind in the same space contribute a single part. */
  space?: string;
  /** Best first. */
  passages: MixPassage[];
  /** For pictures: the model's match scale, when it has one. */
  match?: MatchScale;
  /** Mean similarity of the words to this collection's pictures in this space. */
  level?: number;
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
export function matchProbability(cosine: number, match: MatchScale, level?: number): number {
  const excess =
    level === undefined || match.level === undefined ? 0 : Math.max(0, level - match.level);
  const p =
    1 / (1 + Math.exp(-(Math.exp(match.logitScale) * (cosine - excess / 2) + match.logitBias)));
  return (match.odds * p) / (1 - p + match.odds * p);
}

interface Parts {
  wordsOnly?: boolean;
  k: number;
  keyword: number;
  /** The part in each vector ranking, by the ranking's position. */
  each: number[];
  /** The best vector part before its floor at 0: it orders documents below every anchor. */
  raw: number;
  /** The same in the rankings without a share: it orders the documents only they found. */
  aside: number;
}

const PARTS = ["k", "keyword", "raw", "aside"] as const;

function unweighted(list: MixList, text: boolean) {
  return text && (list.kind === "sound" || (list.kind === "pictures" && !list.match));
}

function order(lists: MixList[], ideal: number, depth?: number[], skip?: Set<string>): Mixed[] {
  const cut = lists.map((l, i) => ({ ...l, passages: l.passages.slice(0, depth?.[i]) }));
  const first = (kind: MixList["kind"]) =>
    cut.find((l) => l.kind === kind && l.passages.length > 0);
  const keywords = first("keywords");
  const part = (score: number) => (ideal > 0 ? Math.min(1, score / ideal) : 0);
  const weight = part(keywords?.passages[0]?.score ?? 0);
  const has = { text: !!first("text"), pictures: !!first("pictures"), sound: !!first("sound") };
  // A ranking without a match probability (sound, or a picture model without a scale) has no
  // share while a text ranking has passages: nothing says how its scores compare with text.
  let picture = has.pictures && !has.text ? 1 : 0;
  if (has.text) {
    for (const { kind, match, level, passages } of cut) {
      if (kind === "pictures" && match && passages[0]) {
        picture = Math.max(picture, matchProbability(passages[0].score, match, level));
      }
    }
  }
  const sound = !has.sound || has.text ? 0 : has.pictures ? 0.5 : 1;
  const shares = (list: MixList) => {
    if (!has.text) return true;
    if (unweighted(list, has.text)) return false;
    return list.kind === "pictures" ? picture > 0 : picture < 1;
  };
  const passages = new Map<string, Parts & { document: string; tier: number }>();
  const at = (p: MixPassage) => {
    let parts = passages.get(p.key);
    if (!parts) {
      parts = {
        document: p.document,
        wordsOnly: p.wordsOnly,
        tier: p.whole ? 0 : p.text ? 2 : 1,
        k: 0,
        keyword: 0,
        raw: Number.NEGATIVE_INFINITY,
        aside: Number.NEGATIVE_INFINITY,
        each: lists.map(() => 0),
      };
      passages.set(p.key, parts);
    }
    return parts;
  };
  for (const [i, list] of cut.entries()) {
    if (list.kind === "keywords") {
      for (const p of list.passages) Object.assign(at(p), { k: part(p.score), keyword: p.score });
      continue;
    }
    const high = list.passages[0]?.score ?? 0;
    const whole = (lists[i] as MixList).passages;
    const floor = (whole[ANCHOR - 1] ?? whole.at(-1))?.score ?? 0;
    for (const p of list.passages) {
      const v = high > floor ? Math.max(0, (p.score - floor) / (high - floor)) : 1;
      const parts = at(p);
      if (high > floor) {
        const at = shares(list) ? "raw" : "aside";
        parts[at] = Math.max(parts[at], (p.score - floor) / (high - floor));
      }
      parts.each[i] = has.text && list.kind === "pictures" && list.match ? picture * v : v;
    }
  }
  // Image and video rankings in one space compete for the same part.
  const partFor = (kind: MixList["kind"]) => {
    // Match the maximum probability used to weight text, even across spaces.
    const strongest = kind === "pictures" && has.text;
    const spaces = new Map<string | number, number[]>();
    for (const [i, list] of cut.entries()) {
      if (list.kind !== kind || !list.passages.length) continue;
      if (unweighted(list, has.text)) continue;
      const space = strongest ? 0 : (list.space ?? i);
      const group = spaces.get(space);
      if (group) group.push(i);
      else spaces.set(space, [i]);
    }
    return (x: Parts) => {
      let sum = 0;
      for (const group of spaces.values()) {
        let best = 0;
        for (const i of group) best = Math.max(best, x.each[i] as number);
        sum += best;
      }
      return spaces.size ? sum / spaces.size : 0;
    };
  };
  const pictures = partFor("pictures");
  const text = partFor("text");
  const audio = partFor("sound");
  const vectorParts = (x: Parts) => {
    const visual = pictures(x);
    const written = (1 - picture) * text(x);
    return {
      vector: (1 - sound) * Math.max(visual, written) + sound * audio(x),
      secondary: Math.min(visual, written),
    };
  };
  const combined = (x: Parts, v: number) => (x.wordsOnly ? x.k : weight * x.k + (1 - weight) * v);
  // A document's parts are each the best of its passages; it is shown at its best single passage.
  const whole = new Map<string, Parts>();
  const shown = new Map<string, { key: string; score: number; tier: number }>();
  const found = new Set<string>();
  for (const x of passages.values()) if (x.tier === 2 && x.keyword > 0) found.add(x.document);
  for (const [key, x] of passages) {
    if (skip?.has(x.document)) continue;
    const d = whole.get(x.document);
    if (!d) whole.set(x.document, { ...x, each: [...x.each] });
    else {
      for (const part of PARTS) d[part] = Math.max(d[part], x[part]);
      x.each.forEach((v, i) => {
        d.each[i] = Math.max(d.each[i] as number, v);
      });
    }
    const score = combined(x, vectorParts(x).vector);
    const had = shown.get(x.document);
    // A place answers before the whole-text row; where full text found a text passage, text answers before a view without it.
    const tier = x.tier === 2 && !found.has(x.document) ? 1 : x.tier;
    if (!had || tier > had.tier || (tier === had.tier && score > had.score))
      shown.set(x.document, { key, score, tier });
  }
  const best = new Map<
    string,
    Mixed & { keyword: number; vector: number; secondary: number; raw: number; aside: number }
  >();
  for (const [document, x] of whole) {
    const { vector: v, secondary } = vectorParts(x);
    const key = (shown.get(document) as { key: string }).key;
    best.set(document, {
      document,
      key,
      score: combined(x, v),
      keyword: x.keyword,
      vector: v,
      secondary,
      raw: x.raw,
      aside: x.aside,
    });
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.keyword - a.keyword ||
        b.vector - a.vector ||
        b.secondary - a.secondary ||
        b.raw - a.raw ||
        b.aside - a.aside ||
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

/**
 * One entry per document, best first; `tops` is each word's best keyword score alone, 0 when no
 * passage holds it. With `shared`, the documents that only a ranking without a share found are
 * left out, but for the one it puts first: they follow every document the other rankings find.
 */
export function mixByScores(lists: MixList[], tops: number[], shared = false): Mixed[] {
  const ideal = idealScore(tops);
  // A ranking without a share leads with its first document alone: its others add nothing to a
  // score, so they come below the anchors with the rest.
  const text = lists.some((l) => l.kind === "text" && l.passages.length > 0);
  const depth = lists.map((l) => (unweighted(l, text) ? 1 : ANCHOR));
  const leading = seatFirsts(
    order(lists, ideal, depth),
    lists.flatMap((l) => (l.passages[0] ? [l.passages[0].document] : [])),
  );
  if (lists.every((l, i) => l.passages.length <= (depth[i] as number))) return leading;
  const seen = new Set(leading.map((m) => m.document));
  const found = new Set(
    lists.flatMap((l, i) => (depth[i] === 1 ? [] : l.passages.map((p) => p.document))),
  );
  return [
    ...leading,
    ...order(lists, ideal, undefined, seen).filter((m) => !shared || found.has(m.document)),
  ];
}
