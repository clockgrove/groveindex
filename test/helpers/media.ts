import type { Embedder, EmbedderInput } from "../../src/embedder.ts";
import type { LoadedView, Source, SourceDocument } from "../../src/source.ts";
import type { Fields } from "../../src/store.ts";
import type { AudioInput, Transcriber, Transcript } from "@clockgrove/groveconvert/media";
import { spokenWav } from "./wav.ts";

export const MEDIA_FIELDS = { kind: "string" } as const satisfies Fields;

/** The caption lines of the audio document's two windows; the scripted transcriber reads one segment per line. */
export const WINDOW_LINES = [
  ["the harbour master describes the foghorn", "ships wait outside the bay"],
  ["lighthouse keeper repairs the lamp", "storm warning for the coast"],
] as const;

/** The windows' time ranges: the second starts at 30 s, so its transcript segments are offset by it. */
export const WINDOWS = [
  { startS: 0, endS: 10 },
  { startS: 30, endS: 40 },
] as const;

interface State {
  doc: Omit<SourceDocument, "version">;
  version: string;
  views: LoadedView[];
}

const bytes = (caption: string): Uint8Array => new Uint8Array(Buffer.from(caption));

function initial(): Map<string, State> {
  const states = new Map<string, State>();
  const add = (id: string, text: string, views: LoadedView[]) =>
    states.set(id, {
      doc: { id, uri: `doc://${id}`, path: id, text, fields: { kind: "fixture" } },
      version: "v1",
      views,
    });
  add("img/lantern", "lantern photograph", [
    { view: "", image: bytes("red lantern glowing on a porch") },
  ]);
  add("img/boat", "boat photograph", [
    { view: "", image: bytes("blue rowing boat on a calm lake") },
  ]);
  add(
    "talk/interview",
    "interview recording",
    WINDOW_LINES.map((lines, i) => ({
      view: `window-${i}`,
      kind: "audio" as const,
      anchor: WINDOWS[i] as { startS: number; endS: number },
      audio: spokenWav(lines.join("\n")),
    })),
  );
  add("notes/handbook", "handbook", [
    {
      view: "ladders",
      kind: "text",
      anchor: { section: ["Safety", "Ladders"] },
      text: "always keep three points of contact on a ladder",
    },
    {
      view: "page-3",
      kind: "text",
      anchor: { page: 3 },
      text: "the quarterly budget covers scaffolding rental",
    },
  ]);
  return states;
}

/** A scripted media source and the handle that changes it. */
export interface MediaSource {
  source: Source;
  /** A source listing only the given documents, sharing this one's state. */
  only(ids: string[]): Source;
  /** Sets a document's `version`, and its views when given. */
  change(id: string, version: string, views?: LoadedView[]): void;
}

/**
 * Image documents whose bytes are captions, an audio document of two timed windows whose bytes
 * are caption lines, and a text document of section- and page-anchored chunks. Each document has
 * a `version`.
 */
export function mediaSource(): MediaSource {
  const states = initial();
  const sourceOf = (ids?: string[]): Source => ({
    async list() {
      return [...states.values()]
        .filter((s) => ids === undefined || ids.includes(s.doc.id))
        .map((s) => ({ ...s.doc, version: s.version }));
    },
    async load(doc) {
      const s = states.get(doc.id);
      if (s === undefined) throw new Error(`no such document ${doc.id}`);
      return { bytes: new Uint8Array(), sha256: `${doc.id}@${s.version}`, views: s.views };
    },
    head: async () => "head-1",
  });
  return {
    source: sourceOf(),
    only: (ids) => sourceOf(ids),
    change(id, version, views) {
      const s = states.get(id);
      if (s === undefined) throw new Error(`no such document ${id}`);
      s.version = version;
      if (views !== undefined) s.views = views;
    },
  };
}

/** What a counted embedder or transcriber was asked. */
export interface Counts {
  images: number;
  texts: number;
  audio: number;
}

/** An embedder wrapped to count the inputs it is asked to embed; it keeps the inner one's inputs and methods. */
export class CountedEmbedder implements Embedder {
  readonly id: string;
  readonly revision: string;
  readonly dimension: number;
  readonly paid?: boolean;
  readonly match?: Embedder["match"];
  readonly inputs?: readonly EmbedderInput[];
  embedImages?: (images: Uint8Array[]) => Promise<Float32Array[]>;
  embedAudio?: (clips: Uint8Array[]) => Promise<Float32Array[]>;
  count: Counts = { images: 0, texts: 0, audio: 0 };
  private readonly inner: Embedder;

  constructor(inner: Embedder) {
    this.inner = inner;
    this.id = inner.id;
    this.revision = inner.revision;
    this.dimension = inner.dimension;
    if (inner.match !== undefined) this.match = inner.match;
    if (inner.paid !== undefined) this.paid = inner.paid;
    if (inner.inputs !== undefined) this.inputs = inner.inputs;
    const images = inner.embedImages?.bind(inner);
    if (images) {
      this.embedImages = (xs) => {
        this.count.images += xs.length;
        return images(xs);
      };
    }
    const audio = inner.embedAudio?.bind(inner);
    if (audio) {
      this.embedAudio = (xs) => {
        this.count.audio += xs.length;
        return audio(xs);
      };
    }
  }

  embedTexts(texts: string[]): Promise<Float32Array[]> {
    this.count.texts += texts.length;
    return this.inner.embedTexts(texts);
  }

  get total(): number {
    return this.count.images + this.count.texts + this.count.audio;
  }

  reset(): void {
    this.count = { images: 0, texts: 0, audio: 0 };
  }
}

/** A transcriber wrapped to count its calls. */
export class CountedTranscriber implements Transcriber {
  readonly id: string;
  readonly revision: string;
  readonly paid: boolean;
  readonly leavesMachine: boolean;
  calls = 0;
  private readonly inner: Transcriber;

  constructor(inner: Transcriber) {
    this.inner = inner;
    this.id = inner.id;
    this.revision = inner.revision;
    this.paid = inner.paid;
    this.leavesMachine = inner.leavesMachine;
  }

  transcribe(audio: AudioInput): Promise<Transcript> {
    this.calls++;
    return this.inner.transcribe(audio);
  }
}
