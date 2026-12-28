import type { StoredText, TextRequest } from "./contract/documents.ts";
import type { ContextPiece, FindQuery } from "./contract/find.ts";
import { GroveIndexError } from "./errors.ts";
import { isDocumentTextRow } from "./indexer.ts";
import { documentText, modalityOf, TEXT_KINDS } from "./portable.ts";
import type { Fields, FilterTerm, StoredRow, Store } from "./store.ts";
import { meetsOrder, versionOrder } from "./where.ts";

/** The hits on a page that does not say: fewer when each brings its context. */
export const pageLimit = ({ limit, context }: FindQuery): number => limit ?? (context ? 10 : 20);

export function searchPage(query: FindQuery) {
  const limit = pageLimit(query);
  const mode = query.mode ?? "hybrid";
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !["hybrid", "keyword", "vector"].includes(mode) ||
    (query.minScore !== undefined && !Number.isFinite(query.minScore)) ||
    (query.passages !== undefined &&
      (!Number.isSafeInteger(query.passages) || query.passages < 1 || query.passages > 20)) ||
    (query.context !== undefined &&
      (!Number.isSafeInteger(query.context) || query.context < 0 || query.context > MAX_TEXT)) ||
    (query.include !== undefined &&
      (!Array.isArray(query.include) || query.include.some((field) => field !== "documentText")))
  )
    throw new GroveIndexError("invalid_input", "Invalid find options.");
  if (mode === "keyword" && (!query.words?.trim() || query.like !== undefined))
    throw new GroveIndexError(
      "invalid_input",
      "Keyword search requires words and accepts no examples.",
    );
  if (mode === "vector" && !query.words?.trim() && ![query.like ?? []].flat().length)
    throw new GroveIndexError("invalid_input", "Vector search requires words or examples.");

  const offset = query.cursor === undefined ? 0 : Number(query.cursor);
  if (
    query.cursor !== undefined &&
    (!Number.isSafeInteger(offset) || offset < 1 || String(offset) !== query.cursor)
  )
    throw new GroveIndexError("invalid_input", "Invalid search cursor.");
  return {
    limit,
    mode,
    offset,
    slice<T extends { score: number }>(ranked: T[]) {
      const floor = query.minScore;
      const eligible = floor === undefined ? ranked : ranked.filter((h) => h.score >= floor);
      const end = offset + limit;
      return {
        hits: eligible.slice(offset, end),
        ...(end < eligible.length && { nextCursor: String(end) }),
      };
    },
  };
}

export function passage(row: StoredRow, words: string): string | undefined {
  const text = row.text;
  if (!isDocumentTextRow(row)) {
    // Media rows carry the document text for indexing, but have no passage of their own.
    if (modalityOf(row.viewKind) !== "text") return undefined;
    if (row.view !== "") return text;
  }
  if (text === undefined) return text;
  const [start, end] = excerpt(text, words, 512);
  return text.slice(start, end);
}

function splitsSurrogatePair(text: string, at: number): boolean {
  return (text.codePointAt(at - 1) ?? 0) > 0xffff;
}

/** Where to cut `size` characters around the first of the words, on whole characters. */
function excerpt(text: string, words: string, size: number): [start: number, end: number] {
  if (text.length <= size) return [0, text.length];
  const lower = text.toLowerCase();
  let match = lower.indexOf(words.toLowerCase());
  if (match < 0) {
    const terms = new Set(words.toLowerCase().match(/[\p{L}\p{N}]+/gu));
    for (const token of text.matchAll(/[\p{L}\p{N}]+/gu)) {
      if (terms.has(token[0].toLowerCase())) {
        match = token.index;
        break;
      }
    }
  }
  let start = Math.max(0, Math.min(text.length - size, match - Math.floor(size / 4)));
  let end = start + size;
  if (splitsSurrogatePair(text, start)) start++;
  if (splitsSurrogatePair(text, end)) end--;
  return [start, end];
}

/** The rows of one document that hold its text, in reading order; none when it has only a name and fields. */
export async function textRows(
  store: Store,
  { tree, id }: Pick<StoredRow, "tree" | "id">,
  fields: Fields,
  /** What the caller may read: the document can have changed since it was found. */
  filter: FilterTerm[],
): Promise<StoredRow[]> {
  const ordered = filter.filter((term) => versionOrder(term, fields));
  const found = await store.query({
    filter: [
      ...filter.filter((term) => !ordered.includes(term)),
      { field: "tree", op: "=", value: tree },
      { field: "id", op: "=", value: id },
    ],
    kinds: [...TEXT_KINDS],
    limit: Number.MAX_SAFE_INTEGER,
  });
  const inOrder = new Intl.Collator("en", { numeric: true });
  const startOf = ({ anchor }: StoredRow) =>
    anchor && "startS" in anchor ? anchor.startS : undefined;
  return found
    .map(({ row }) => row)
    .filter((row) => {
      if (!row.text || !meetsOrder(row.fields, ordered)) return false;
      // A document listed without text of its own is searched by its field values.
      const { path, uri, sidecar } = row;
      const stand = documentText(
        { id, path, uri, version: "", fields: row.fields, sidecar },
        fields,
      );
      return !(isDocumentTextRow(row) || row.view === "") || row.text !== stand;
    })
    .sort((a, b) => {
      // The document's own text, then its passages by number, then segments by time.
      const own = Number(isDocumentTextRow(b)) - Number(isDocumentTextRow(a));
      const kind = Number(b.viewKind === "text") - Number(a.viewKind === "text");
      const time = (startOf(a) ?? 0) - (startOf(b) ?? 0);
      return own || kind || time || inOrder.compare(a.key, b.key);
    });
}

/** The most characters of a text that one answer holds. */
export const MAX_TEXT = 200_000;

/** Longer than the overlap of two passages: a sixteenth of a model's window of 256 tokens. */
const MAX_OVERLAP = 160;

function overlapOf(before: string, next: string): number {
  for (let n = Math.min(MAX_OVERLAP, next.length, before.length); n > 3; n--) {
    if (before.endsWith(next.slice(0, n))) return n;
  }
  return 0;
}

/**
 * Puts a document's text together from its rows in reading order; `starts` gives where each
 * begins. With `overlaps`, neighbouring passages may repeat a few words, which are kept once.
 */
export function joinText(rows: StoredRow[], overlaps: boolean): { text: string; starts: number[] } {
  // A document's own text already holds its passages.
  const own = rows[0] && isDocumentTextRow(rows[0]) ? rows[0].text! : undefined;
  let text = rows[0]?.text ?? "";
  let from = 0;
  const starts = rows.map((row, i) => {
    if (i === 0) return 0;
    const next = row.text!;
    if (own !== undefined) {
      let at = own.indexOf(next, from);
      // A passage that continues a table starts with the table's header, which stands further up.
      if (at < 0) at = own.indexOf(next.split("\n").slice(2).join("\n") || next, from);
      if (at >= 0) {
        from = at;
        return at;
      }
    }
    const before = rows[i - 1]!;
    const same = JSON.stringify(before.anchor) === JSON.stringify(row.anchor);
    const repeated = overlaps && same ? overlapOf(before.text!, next) : 0;
    // A passage that the next one continues ends with the space or line break between them.
    if (repeated === 0 && !/\s$/.test(before.text!)) text += "\n\n";
    const start = text.length - repeated;
    text += next.slice(repeated);
    return start;
  });
  return { text, starts };
}

export async function wholeText(
  store: Store,
  row: StoredRow,
  fields: Fields,
  filter: FilterTerm[],
  overlaps: boolean,
) {
  const rows = await textRows(store, row, fields, filter);
  return rows.length > 0 ? joinText(rows, overlaps).text : undefined;
}

/** The slice of a document's text a request asks for. */
export function textSlice(rows: StoredRow[], request: TextRequest, overlaps: boolean): StoredText {
  const { view, offset, limit = 20_000 } = request;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > MAX_TEXT ||
    (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0 || view !== undefined))
  )
    throw new GroveIndexError(
      "invalid_input",
      "Expected a text limit from 1 to 200000, and either a view or a non-negative offset.",
    );
  const { text, starts } = joinText(rows, overlaps);
  let start = offset ?? 0;
  if (view !== undefined) {
    const at = rows.findIndex((row) => row.view === view && !isDocumentTextRow(row));
    if (at < 0) {
      throw new GroveIndexError("not_found", `The document has no text at view "${view}".`, {
        details: { view },
      });
    }
    // The passage in the middle, or from its start when it does not fit.
    const spare = Math.max(0, limit - (rows[at]!.text?.length ?? 0));
    start = Math.max(0, Math.min(starts[at]! - Math.floor(spare / 2), text.length - limit));
  }
  if (splitsSurrogatePair(text, start)) start--;
  let end = Math.min(text.length, start + limit);
  // A one-unit page must include the entire pair to advance.
  if (splitsSurrogatePair(text, end)) end += end === start + 1 ? 1 : -1;
  return {
    content: text.slice(start, end),
    offset: Math.min(start, text.length),
    length: text.length,
    ...(end < text.length && { nextOffset: end }),
  };
}

/** How many of a document's matching passages its context is drawn from. */
export const CONTEXT_PASSAGES = 5;

/** The page, slide, sheet or section a passage lies in. */
function placeOf({ anchor }: StoredRow): string | undefined {
  if (!anchor || "startS" in anchor) return undefined;
  const inside = anchor.attachment ? `${JSON.stringify(anchor.attachment)} ` : "";
  if ("page" in anchor) return `${inside}page ${anchor.page}`;
  if ("sheet" in anchor) return `${inside}sheet ${anchor.sheet}`;
  return JSON.stringify(anchor);
}

/** A text up to its last space, or all of it when it has none. */
function withoutLastWord(text: string): string {
  let end = text.length;
  while (end > 0 && !/\s/.test(text[end - 1]!)) end--;
  return end > 0 ? text.slice(0, end).trimEnd() : text;
}

/**
 * The text around a document's matching passages, `matched` best first: as many of them as fit in
 * `limit` characters, then each widened to its page, slide, sheet or section, or to its neighbours
 * when it has none. The pieces are in reading order and share no text. `rows` is the document's text
 * in reading order.
 */
export function contextOf(
  rows: StoredRow[],
  matched: StoredRow[],
  words: string,
  limit: number,
  overlaps: boolean,
): ContextPiece[] {
  const { text, starts } = joinText(rows, overlaps);
  // A document's own text repeats its passages, save for what stands before the first of them.
  const own = rows[0] && isDocumentTextRow(rows[0]) ? rows[0] : undefined;
  const cut = own && rows.length > 1 ? 1 : 0;
  const pieces = rows.slice(cut).map((row, i) => {
    const start = starts[i + cut]!;
    const next = starts[i + cut + 1] ?? text.length;
    return { row, place: placeOf(row), start, end: next > start ? next : start + row.text!.length };
  });
  const first = pieces[0]?.start ?? 0;
  if (own && cut && text.slice(0, first).trim()) {
    pieces.unshift({ row: own, place: undefined, start: 0, end: first });
  }

  function indexOf(row: StoredRow): number {
    if (isDocumentTextRow(row)) {
      const [start] = excerpt(text, words, 1);
      return pieces.findIndex((piece) => piece.start <= start && start < piece.end);
    }
    const at = pieces.findIndex((piece) => piece.row.key === row.key);
    if (at >= 0) return at;
    // An image or sound: the text of its place, or what is said at its time.
    const place = placeOf(row);
    if (place !== undefined) return pieces.findIndex((piece) => piece.place === place);
    const time = row.anchor && "startS" in row.anchor ? row.anchor : undefined;
    return pieces.findIndex(({ row: { anchor } }) => {
      if (!time || !anchor || !("startS" in anchor)) return false;
      return anchor.startS < time.endS && time.startS < anchor.endS;
    });
  }

  const taken = new Set<number>();
  let length = 0;
  function take(at: number): boolean {
    if (taken.has(at)) return true;
    const size = pieces[at]!.end - pieces[at]!.start;
    if (length + size > limit) return false;
    taken.add(at);
    length += size;
    return true;
  }

  const found = [...new Set(matched.map(indexOf))].filter((at) => at >= 0);
  const best = pieces[found[0] ?? -1];
  if (!best) return [];
  if (best.end - best.start > limit) {
    const passage = text.slice(best.start, best.end);
    const [start, end] = excerpt(passage, words, limit);
    const part = passage.slice(start, end);
    // Whole words, unless it is all one word.
    const from = start === 0 || !/\s/.test(part) ? 0 : /^\S*\s*/.exec(part)![0].length;
    const whole = end === passage.length ? part : withoutLastWord(part);
    return [
      {
        text: whole.slice(from) || part,
        offset: best.start + start + (whole.length > from ? from : 0),
      },
    ];
  }
  for (const at of found.filter(take)) {
    const { place } = pieces[at]!;
    const within = (i: number) =>
      pieces[i] !== undefined && (place === undefined || pieces[i].place === place) && take(i);
    let from = at;
    let to = at;
    for (let more = true; more; ) {
      const next = within(to + 1);
      if (next) to++;
      const before = within(from - 1);
      if (before) from--;
      more = next || before;
    }
  }

  const context: { start: number; end: number }[] = [];
  for (const at of [...taken].sort((a, b) => a - b)) {
    const { start, end } = pieces[at]!;
    const before = context.at(-1);
    if (before?.end === start) before.end = end;
    else context.push({ start, end });
  }
  return context.map(({ start, end }) => ({
    text: text.slice(start, end).trimEnd(),
    offset: start,
  }));
}
