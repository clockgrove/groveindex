/**
 * The container bench's collection: a large collection made from a few thousand real embeddings.
 * Each passage is six sentences of these docs, and its vector is the mean of the sentences' own
 * embeddings with a little noise. Each image is an 8 x 8 PNG of its own, and its vector lies between
 * those of two of 64 drawn pictures. A recording is five minutes of sound windows and a transcript,
 * and a video has frames too; a sound's vector lies between those of two of 64 made ones. So the row
 * counts, vector sizes, full-text index and queries are those of a real collection, and its rankings
 * mean nothing.
 */
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import { type Embedder, normalize } from "../../src/embedder.ts";
import type { FindQuery } from "../../src/contract/find.ts";
import type { LoadedView, Source } from "../../src/source.ts";

/**
 * Names what the documents and their vectors are made of. Change it with either: a kept copy of an
 * earlier recipe is then built again, and sizes of one recipe alone are compared.
 */
export const RECIPE = 3;
const SENTENCES = 6;
const PASSAGES = 3;
/** The pictures, and the sounds, that vectors are blended from. */
const BASE = 64;
/** A recording or a video has a window of sound, and a video a frame, every 10 seconds for 5 minutes. */
const WINDOWS = 30;
const WINDOW_S = 10;
/** Passages of its transcript. */
const SPOKEN = 6;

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

const digest = (of: string | Uint8Array) => createHash("sha256").update(of).digest();
const sha256 = (of: string | Uint8Array) => digest(of).toString("hex");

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
export const picture = (seed: string, size = 224): Uint8Array => PNG.sync.write(drawn(seed, size));

function drawn(seed: string, size: number): PNG {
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
  return png;
}

/**
 * The picture of an image or a frame, 8 x 8. `random` tells only 2^32 names apart, which some of a
 * million share, so the colours of its last row are the hash of its name.
 */
function ownPicture(name: string): Uint8Array {
  const png = drawn(name, 8);
  const hash = digest(name);
  for (let x = 0; x < 8; x++) hash.copy(png.data, (7 * 8 + x) * 4, x * 3, x * 3 + 3);
  return PNG.sync.write(png);
}

/** A made sound: two tones that fade, as a WAV. */
export function sound(seed: string, samples = 32_000): Uint8Array {
  const next = random(seed);
  const tones = Array.from({ length: 2 }, () => ({
    turn: ((100 + next() * 4_000) * 2 * Math.PI) / RATE,
    fade: (next() * 4) / samples,
  }));
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const tone = tones.reduce((sum, t) => sum + Math.sin(i * t.turn) * Math.exp(-i * t.fade), 0);
    data.writeInt16LE(Math.round((tone + (next() - 0.5) / 5) * 12_000), i * 2);
  }
  return wavOf(data);
}

/** The samples a second of a made sound. */
const RATE = 16_000;
/** A WAV of one channel with these samples of 16 bits. */
function wavOf(data: Uint8Array): Uint8Array {
  const wav = Buffer.alloc(44 + data.length);
  wav.write("RIFF");
  wav.writeUInt32LE(36 + data.length, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(data.length, 40);
  wav.set(data, 44);
  return wav;
}

/** The sound of a window: its samples are the hash of its name, so no two are the same. */
const ownSound = (name: string) => wavOf(digest(name));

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

type Kind = "text" | "image" | "recording" | "video";

/** Of 200 documents, 120 are texts, 76 images, 3 recordings and 1 a video. */
function kindOf(n: number): Kind {
  if (n % 5 < 3) return "text";
  // Moved on by one every 1,000 documents, so that each `part` has some of them.
  const turn = (Math.floor(n / 5) + Math.floor(n / 1_000)) % 40;
  if (n % 5 === 3 || turn > 3) return "image";
  return turn > 0 ? "recording" : "video";
}
export const idOf = (n: number) => `${kindOf(n)}-${n}`;

/** The number of the text that comes after `n` others. */
const textNumber = (n: number) => Math.floor(n / 3) * 5 + (n % 3);

const image = (view: string, name: string): LoadedView => ({ view, image: ownPicture(name) });

/** The hash of the picture that is an image. */
export const pictureHash = (id: string) => sha256(ownPicture(id));

/** The second collection, of texts alone, in the same table. */
export const BESIDE = "notes";
export const besideOf = (documents: number) => Math.ceil(documents / 20);
/** No text of the second collection has the id of one in the first. */
export const besideId = (documents: number, n: number) =>
  `text-${Math.ceil(documents / 5) * 5 + textNumber(n)}`;

/** The documents with these ids. */
export function collection(ids: string[], lines: string[]): Source {
  return {
    origin: "bench",
    list: async () =>
      ids.map((id) => ({
        id,
        uri: `bench:${id}`,
        path: id,
        version: "1",
        fields: {
          name: id,
          title: pick(lines, random(`title-${numberOf(id)}`)),
          topic: topicOf(id),
          part: partOf(id),
        },
      })),
    load: async ({ id }) => {
      const topic = topicOf(id);
      const from = topic === "none" ? lines : topicLines(lines, Number(topic));
      const next = random(id);
      const passage = () => Array.from({ length: SENTENCES }, () => pick(from, next)).join("\n");
      const kind = id.split("-")[0] as Kind;
      if (kind === "image") {
        const only = image("", id);
        return { bytes: only.image!, views: [only] };
      }
      if (kind === "text") {
        const views = Array.from({ length: PASSAGES }, (_, i): LoadedView => {
          const anchor = { page: i + 1 };
          return { view: `p${i}`, kind: "text", anchor, text: passage(), context: "" };
        });
        // Of its own, so that a hash names one document.
        return { bytes: new Uint8Array(), sha256: sha256(id), views };
      }
      const span = (i: number, seconds: number) => ({
        anchor: { startS: i * seconds, endS: (i + 1) * seconds },
      });
      const windows = Array.from({ length: WINDOWS }, (_, i) => span(i, WINDOW_S));
      const views: LoadedView[] = [
        ...(kind === "video"
          ? windows.map((at, i) => ({ ...image(`f${i}`, `${id}-${i}`), ...at }))
          : []),
        ...windows.map((at, i) => ({
          view: `w${i}`,
          kind: "audio" as const,
          ...at,
          audio: ownSound(`${id}-${i}`),
        })),
        ...Array.from({ length: SPOKEN }, (_, i) => ({
          view: `t${i}`,
          kind: "transcript" as const,
          ...span(i, (WINDOWS * WINDOW_S) / SPOKEN),
          text: passage(),
        })),
      ];
      return { bytes: new Uint8Array(), sha256: sha256(id), views };
    },
  };
}

/**
 * The lines of a text that are embedded. A document's own text holds its name too, which no other
 * has: a model would embed as many names as there are documents, and each would stay in memory.
 */
const sentencesOf = (text: string) => {
  const lines = text.split("\n");
  const others = lines.filter((line) => !/^[a-z]+-\d+$/.test(line));
  return others.length ? others : lines;
};

/** Stands in for `inner` while indexing: the same space, with vectors blended from a few real ones. */
export function blended(inner: Embedder): Embedder {
  const known = new Map<string, Float32Array>();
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
  /** Vectors that lie between two of a few real ones. */
  const between = (embed: () => Promise<Float32Array[]>) => {
    let base: Promise<Float32Array[]> | undefined;
    return async (media: Uint8Array[]) => {
      base ??= embed();
      const real = await base;
      return media.map((bytes) => {
        const seed = sha256(bytes);
        const next = random(`pair-${seed}`);
        return blend([pick(real, next), pick(real, next)], seed);
      });
    };
  };
  return {
    id: inner.id,
    revision: inner.revision,
    dimension: inner.dimension,
    ...(inner.inputs && { inputs: inner.inputs }),
    ...(inner.match && { match: inner.match }),
    ...(inner.passageModel && { passageModel: inner.passageModel }),
    async embedTexts(texts) {
      const lines = [...new Set(texts.flatMap(sentencesOf))];
      const fresh = lines.filter((line) => !known.has(line));
      for (let i = 0; i < fresh.length; i += 32) {
        const some = fresh.slice(i, i + 32);
        for (const [k, v] of (await inner.embedTexts(some)).entries()) known.set(some[k]!, v);
      }
      return texts.map((text) =>
        blend(
          sentencesOf(text).map((line) => known.get(line)!),
          text,
        ),
      );
    },
    ...(inner.embedImages && {
      embedImages: between(() =>
        inner.embedImages!(Array.from({ length: BASE }, (_, i) => picture(`base-${i}`))),
      ),
    }),
    ...(inner.embedAudio && {
      embedAudio: between(() =>
        inner.embedAudio!(Array.from({ length: BASE }, (_, i) => sound(`base-${i}`))),
      ),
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
