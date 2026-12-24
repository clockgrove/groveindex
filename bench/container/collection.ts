/**
 * The container bench's collection: a large collection made from a few thousand real embeddings.
 * Each passage is six sentences of these docs, and its vector is the mean of the sentences' own
 * embeddings with a little noise. Each image is an 8 x 8 PNG of its own, and its vector lies between
 * those of two of 64 drawn pictures. So the row counts, vector sizes, full-text index and queries are
 * those of a real collection, and its rankings mean nothing.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import { type Embedder, normalize } from "../../src/embedder.ts";
import type { FindQuery } from "../../src/contract/find.ts";
import type { LoadedView, Source } from "../../src/source.ts";

const SENTENCES = 6;
const PASSAGES = 3;
const PICTURES = 64;
/** Of 5 documents, this many are text. */
const TEXT_OF_FIVE = 3;

/** Repeatable numbers in [0, 1) from a seed. */
export function random(seed: string): () => number {
  let state = createHash("sha256").update(seed).digest().readUInt32BE(0);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Sentences of 6 to 30 plain words from this repository's docs. */
export async function sentences(): Promise<string[]> {
  const docs = join(import.meta.dirname, "../../docs");
  const found = new Set<string>();
  for (const name of (await readdir(docs)).filter((n) => n.endsWith(".md")).sort()) {
    const text = (await readFile(join(docs, name), "utf8")).replace(/```[\s\S]*?```/g, "");
    for (const sentence of text.split(/\n|(?<=[.?!])\s/)) {
      const words = sentence.trim().split(/\s+/);
      if (words.length >= 6 && words.length <= 30 && /^[A-Z][^|<>[\]]+[.?!]$/.test(sentence.trim()))
        found.add(words.join(" "));
    }
  }
  return [...found];
}

/** A drawn picture: a gradient with a few rectangles on it. */
export function picture(seed: string, size = 224): Uint8Array {
  const next = random(seed);
  const png = new PNG({ width: size, height: size });
  const [from, to] = [0, 1].map(() => [next() * 255, next() * 255, next() * 255]) as [
    number[],
    number[],
  ];
  const boxes = Array.from({ length: 5 }, () => ({
    x: next() * size,
    y: next() * size,
    width: (next() * size) / 2,
    height: (next() * size) / 2,
    colour: [next() * 255, next() * 255, next() * 255],
  }));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const box = boxes.findLast(
        (b) => x >= b.x && x < b.x + b.width && y >= b.y && y < b.y + b.height,
      );
      for (let c = 0; c < 3; c++) {
        const blend = from[c]! + ((to[c]! - from[c]!) * (x + y)) / (2 * size);
        png.data[(y * size + x) * 4 + c] = box ? box.colour[c]! : blend;
      }
      png.data[(y * size + x) * 4 + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

const pick = <T>(from: T[], next: () => number): T => from[Math.floor(next() * from.length)]!;

/** Of 10 documents, one is a text about a single topic: its sentences are neighbours in the docs. */
export const TOPICS = 40;
export const topicLines = (lines: string[], topic: number) => {
  const size = Math.floor(lines.length / TOPICS);
  return lines.slice(topic * size, (topic + 1) * size);
};
const numberOf = (id: string) => Number(id.split("-")[1]);
/** The values a document has for its `topic` and `part` fields. */
export const topicOf = (id: string) =>
  numberOf(id) % 10 ? "none" : String((numberOf(id) / 10) % TOPICS);
export const partOf = (id: string) => String(Math.floor(numberOf(id) / 10) % 100);

const isText = (n: number) => n % 5 < TEXT_OF_FIVE;
export const idOf = (n: number) => `${isText(n) ? "text" : "image"}-${n}`;

/** `documents` documents: three texts of three passages for every two images. */
export function collection(documents: number, lines: string[]): Source {
  return {
    origin: "bench",
    list: async () =>
      Array.from({ length: documents }, (_, n) => {
        const id = idOf(n);
        const title = pick(lines, random(`title-${n}`));
        return {
          id,
          uri: `bench:${id}`,
          path: id,
          version: "1",
          fields: { name: id, title, topic: topicOf(id), part: partOf(id) },
        };
      }),
    load: async ({ id }) => {
      const n = numberOf(id);
      const topic = topicOf(id);
      const from = topic === "none" ? lines : topicLines(lines, Number(topic));
      const next = random(id);
      if (!isText(n)) {
        const image = picture(id, 8);
        return { bytes: image, views: [{ view: "", image }] };
      }
      const views: LoadedView[] = Array.from({ length: PASSAGES }, (_, i) => ({
        view: `p${i}`,
        kind: "text",
        anchor: { type: "page", page: i + 1 },
        text: Array.from({ length: SENTENCES }, () => pick(from, next)).join("\n"),
        context: "",
      }));
      return { bytes: new Uint8Array(), views };
    },
  };
}

/** Stands in for `inner` while indexing: the same space, with vectors blended from a few real ones. */
export function blended(inner: Embedder): Embedder {
  const known = new Map<string, Float32Array>();
  let pictures: Promise<Float32Array[]> | undefined;
  const blend = (vectors: Float32Array[], seed: string) => {
    const next = random(seed);
    const noise = 0.2 / Math.sqrt(inner.dimension);
    const weights = vectors.map(() => 0.5 + next());
    return normalize(
      Float32Array.from({ length: inner.dimension }, (_, i) =>
        vectors.reduce((sum, v, k) => sum + v[i]! * weights[k]!, (next() - 0.5) * noise),
      ),
    );
  };
  return {
    id: inner.id,
    revision: inner.revision,
    dimension: inner.dimension,
    ...(inner.inputs && { inputs: inner.inputs }),
    ...(inner.match && { match: inner.match }),
    ...(inner.passageModel && { passageModel: inner.passageModel }),
    async embedTexts(texts) {
      const lines = [...new Set(texts.flatMap((text) => text.split("\n")))];
      const fresh = lines.filter((line) => !known.has(line));
      for (let i = 0; i < fresh.length; i += 32) {
        const some = fresh.slice(i, i + 32);
        for (const [k, v] of (await inner.embedTexts(some)).entries()) known.set(some[k]!, v);
      }
      return texts.map((text) =>
        blend(
          text.split("\n").map((line) => known.get(line)!),
          text,
        ),
      );
    },
    ...(inner.embedImages && {
      async embedImages(images) {
        pictures ??= inner.embedImages!(
          Array.from({ length: PICTURES }, (_, i) => picture(`base-${i}`)),
        );
        const base = await pictures;
        return images.map((image) => {
          const seed = createHash("sha256").update(image).digest("hex");
          const next = random(`pair-${seed}`);
          return blend([pick(base, next), pick(base, next)], seed);
        });
      },
    }),
  };
}

/** Queries no two of which are the same, so that no cache answers one. */
export function queries(kind: "words" | "like", count: number, lines: string[]): FindQuery[] {
  const asked = new Set<string>();
  return Array.from({ length: count }, (_, i): FindQuery => {
    const next = random(`${kind}-query-${i}`);
    if (kind === "like")
      return {
        like: [{ image: Buffer.from(picture(`query-${i}`)).toString("base64") }],
        limit: 10,
      };
    const letters = () =>
      pick(lines, next)
        .replace(/[^\p{L}\s]/gu, " ")
        .split(/\s+/);
    let words: string;
    do words = `${letters().slice(0, 4).join(" ")} ${letters()[1]}`.trim();
    while (asked.has(words));
    asked.add(words);
    return { words, limit: 10 };
  });
}
