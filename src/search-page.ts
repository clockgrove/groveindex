import type { FindQuery } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import { isDocumentTextRow } from "./indexer.ts";
import type { Row, Store } from "./store.ts";

export function searchPage(query: FindQuery) {
  const limit = query.limit ?? 20;
  const mode = query.mode ?? "hybrid";
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !["hybrid", "keyword", "vector"].includes(mode) ||
    (query.minScore !== undefined && !Number.isFinite(query.minScore)) ||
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

/** Media and synthetic rows carry the whole document instead of a view's own text. */
export function passage(row: Row, words: string): string | undefined {
  const text = row.text;
  if (
    text === undefined ||
    text.length <= 512 ||
    (!isDocumentTextRow(row) &&
      row.view !== "" &&
      (row.viewKind === "text" || row.viewKind === "transcript"))
  )
    return text;
  const match = text.toLowerCase().indexOf(words.toLowerCase());
  const start = Math.max(0, Math.min(text.length - 512, match - 128));
  return text.slice(start, start + 512);
}

export async function wholeText(store: Store, row: Row): Promise<string | undefined> {
  if (isDocumentTextRow(row) || (row.viewKind !== "text" && row.viewKind !== "transcript"))
    return row.text;
  // A document's own row can sort anywhere among its views, including punctuation names.
  const rows = await store.query({
    filter: [
      { field: "tree", op: "=", value: row.tree },
      { field: "id", op: "=", value: row.id },
    ],
    kinds: ["text"],
    limit: Number.MAX_SAFE_INTEGER,
  });
  return rows.find((h) => isDocumentTextRow(h.row))?.row.text ?? row.text;
}
