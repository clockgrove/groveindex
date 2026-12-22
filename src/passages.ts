import { chunk, ConvertError } from "@clockgrove/groveconvert";
import type { CanonicalDocument, Chunk } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";

export interface PassageModel {
  window: number;
  /** Includes the tokenizer's special tokens. */
  count: (input: string) => number;
  prefix?: string;
}

/** A piece of a document and the title and headings it is embedded with. */
export interface Passage extends Chunk {
  context: string;
}

export function passageInput(model: PassageModel, context: string, text: string): string {
  return (model.prefix ?? "") + (context ? `${context}\n` : "") + text;
}

/** The labels that leave half the window for the text: the outermost go first, then the end of the last. */
function labelOf(labels: string[], model?: PassageModel): string {
  const fits = (s: string) => !model || model.count(passageInput(model, s, "")) <= model.window / 2;
  for (let from = 0; from < labels.length; from++) {
    const label = labels.slice(from).join(" › ");
    if (fits(label)) return label;
  }
  let last = Array.from(labels.at(-1) ?? "");
  while (!fits(last.join(""))) last = last.slice(0, Math.floor(last.length / 2));
  return last.join("").trimEnd();
}

/**
 * A piece's Markdown, with the header its table began with. Where the next piece goes on in the same
 * paragraph, list or code, the space or line break between them is kept, so the two join as they were.
 */
function markdownOf(document: CanonicalDocument, piece: Chunk, next: Chunk | undefined): string {
  const { header, start } = piece;
  const text = piece.text.trimEnd();
  if (header !== undefined) {
    return `${header}\n${header.replace(/(?:\\.|[^\\|])+/g, " --- ")}\n${text}`;
  }
  if (!next || piece.path.length > 0 || next.path.length > 0 || next.header !== undefined) {
    return text;
  }
  const between = document.markdown.slice(start, next.start).slice(text.length);
  return /^(?:[ \t]+|[ \t]*\r?\n)$/.test(between) ? text + between : text;
}

/**
 * A document's pieces, cut by GroveConvert to fit the model's window with their title and headings, or
 * at its usual length without a model. `titles` go before the headings.
 */
export function passages(
  document: CanonicalDocument,
  titles: string[],
  model?: PassageModel,
): Passage[] {
  const labels = new Map<string, string>();
  const contextOf = (headings: string[]): string => {
    const key = JSON.stringify(headings);
    let label = labels.get(key);
    if (label === undefined) {
      label = labelOf([...titles, ...headings].filter(Boolean), model);
      labels.set(key, label);
    }
    return label;
  };
  try {
    const chunks = chunk(
      document,
      model && {
        size: ({ headings, plain }) => model.count(passageInput(model, contextOf(headings), plain)),
        max: model.window,
        overlap: Math.floor(model.window / 16),
      },
    );
    return chunks
      .map((c, i) => ({
        ...c,
        text: markdownOf(document, c, chunks[i + 1]),
        plain: c.plain.trim(),
        context: contextOf(c.headings),
      }))
      .filter(({ plain }) => plain !== "");
  } catch (cause) {
    if (!(cause instanceof ConvertError)) throw cause;
    throw new GroveIndexError(
      "invalid_input",
      `Cannot cut the text into passages: ${cause.message}`,
      {
        cause,
      },
    );
  }
}
