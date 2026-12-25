import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { chunk, ConvertError } from "@clockgrove/groveconvert";
import type { CanonicalDocument, Chunk } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";

/** What a passage model counts, said so that another process can count the same: characters (UTF-16 units), UTF-8 bytes, or tokens of the tokenizer in a folder holding `tokenizer.json` and `tokenizer_config.json`. */
export type Measure = "characters" | "bytes" | { tokenizer: string };

/** A passage model as plain data. */
export interface ModelSpec {
  window: number;
  prefix?: string;
  measure: Measure;
}

export interface PassageModel {
  window: number;
  /** Includes the tokenizer's special tokens. */
  count: (input: string) => number;
  prefix?: string;
  /** Absent, the model can only be used in its own process. */
  measure?: Measure;
}

/** For a model whose tokenizer is not at hand: about 250 tokens of English. */
export const CHARACTERS: PassageModel = {
  window: 1000,
  count: (input) => input.length,
  measure: "characters",
};

/** The passage model a `ModelSpec` describes, counting as the one it was taken from. */
export async function measuredModel(spec: ModelSpec): Promise<PassageModel> {
  const { window, prefix, measure } = spec;
  let count: (input: string) => number;
  if (measure === "characters") count = (input) => input.length;
  else if (measure === "bytes") count = (input) => Buffer.byteLength(input);
  else {
    // What the transformers library counts with, without the image and model runtimes it loads.
    const { Tokenizer } = await import("@huggingface/tokenizers");
    const read = async (name: string) =>
      JSON.parse(await readFile(join(measure.tokenizer, name), "utf8"));
    const tokenizer = new Tokenizer(
      await read("tokenizer.json"),
      await read("tokenizer_config.json"),
    );
    count = (text) => tokenizer.encode(text).ids.length;
  }
  return { window, ...(prefix !== undefined && { prefix }), measure, count };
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

const joinedText = (texts: string[]) =>
  texts.map((text, i) => (i < texts.length - 1 ? text.trimEnd() : text)).join("\n\n");

/**
 * A document's pieces, cut by GroveConvert to fit the model's window with their title and headings, or
 * at its usual length without a model. `titles` go before the headings, and headings that
 * repeat the end of the titles are left out.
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
      let same = Math.min(titles.length, headings.length);
      while (same > 0 && titles.slice(-same).some((title, i) => title !== headings[i])) same--;
      label = labelOf(
        [...titles, ...headings.slice(same)].filter((s, i, all) => s && s !== all[i - 1]),
        model,
      );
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
    const pieces: Passage[] = [];
    /** Pieces with nothing to read, such as link definitions: they stay with a neighbour, so no Markdown is lost. */
    let mute: { path: string; start: number; texts: string[] } | undefined;
    /** What follows the last passage. Joined once: a picture's data in the Markdown is many pieces. */
    let after: string[] = [];
    const settle = () => {
      const last = pieces.at(-1);
      if (last && after.length) last.text = joinedText([last.text, ...after]);
      after = [];
    };
    for (const [i, c] of chunks.entries()) {
      const text = markdownOf(document, c, chunks[i + 1]);
      const plain = c.plain.trim();
      const path = c.path.join();
      const before = pieces.at(-1);
      if (plain === "") {
        if (before && before.path.join() === path) {
          after.push(text);
          before.end = c.end;
        } else if (mute) {
          mute.path = path;
          mute.texts.push(text);
        } else mute = { path, start: c.start, texts: [text] };
        continue;
      }
      const joined = mute?.path === path ? mute : undefined;
      mute = undefined;
      settle();
      pieces.push({
        ...c,
        ...(joined && { start: joined.start }),
        text: joined ? joinedText([...joined.texts, text]) : text,
        plain,
        context: contextOf(c.headings),
      });
    }
    settle();
    return pieces;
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
