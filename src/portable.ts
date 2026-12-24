/** Helpers the client shares with the rest of the package. Loads no `node:` module. */
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobStatus } from "./contract/jobs.ts";
import type { SyncDocument, SyncRequest, SyncView } from "./contract/sync.ts";
import type { Embedder, EmbedderInput } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import type { SourceDocument, ViewKind } from "./source.ts";
import type { Fields } from "./store.ts";

/**
 * Text as full text reads it: letters and digits, with a space for all else, so that "song" finds
 * `song.mp3`. Latin letters lose their accents here, before the index stems, so that "ecole" finds
 * "école". A joiner between two letters is part of the word, as in Persian. Both what is searched
 * and the query go through it.
 */
export const plainWords = (text: string): string =>
  text
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{Mn}+/gu, "$1")
    .normalize("NFC")
    .replace(
      /(?:(?<![\p{L}\p{M}])[\u200c\u200d]|[\u200c\u200d](?!\p{L})|[^\p{L}\p{M}\p{N}\u200c\u200d])+/gu,
      " ",
    )
    .trim();

/** A text query's quoted phrases, and its other words. Neither holds a run without a letter or digit. */
export function queryText(text: string): { phrases: string[]; words: string } {
  const hasWord = (s: string) => /[\p{L}\p{N}]/u.test(s);
  const phrases: string[] = [];
  const rest = text
    .replace(/[“”„‟«»]/g, '"')
    .replace(/"([^"]*)"/g, (_, phrase: string) => {
      if (hasWord(phrase)) phrases.push(phrase);
      return " ";
    })
    .replaceAll('"', " ");
  return { phrases, words: hasWord(rest) ? rest : "" };
}

export function toBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") return Buffer.from(bytes).toString("base64");
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}

export function fromBase64(text: string): Uint8Array {
  if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(text, "base64"));
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

/** The input a view of this kind is embedded as; a view without a kind is an image. */
export const modalityOf = (kind: ViewKind | undefined): EmbedderInput =>
  kind === "audio" || kind === "video"
    ? kind
    : kind === undefined || kind === "image"
      ? "image"
      : "text";

/** The inputs an embedder takes: its `inputs`, else those its methods provide, in the order image, text, audio, video. */
export function inputsOf(e: Embedder): EmbedderInput[] {
  if (e.inputs) return [...e.inputs];
  const out: EmbedderInput[] = [];
  if (e.embedImages) out.push("image");
  out.push("text");
  if (e.embedAudio) out.push("audio");
  if (e.embedVideo) out.push("video");
  return out;
}

/** The text a document is full-text indexed and embedded by. */
export function documentText(doc: SourceDocument, fields: Fields): string {
  if (doc.text !== undefined) return doc.text;
  return Object.entries(fields)
    .flatMap(([name, type]) => {
      const v = doc.fields?.[name];
      return type === "number" || v === undefined ? [] : [v].flat();
    })
    .concat(
      Object.values(doc.sidecar ?? {})
        .flat()
        .filter((v): v is string => typeof v === "string"),
    )
    .filter((s): s is string => typeof s === "string" && s !== "")
    .join("\n");
}

/** What a text view is embedded by: its plain text, where that differs from the Markdown it shows. */
export const viewInput = (v: { plain?: string; text?: string }): string | undefined =>
  v.plain ?? v.text;

/** What a document's own text is embedded by: its views' plain text where they hold all of it. */
export function documentInput(
  doc: SourceDocument,
  fields: Fields,
  views: { plain?: string; text?: string }[],
): string {
  const inputs = doc.textInViews ? views.map(viewInput).filter((s) => s !== undefined) : [];
  return inputs.length > 0 ? inputs.join("\n\n") : documentText(doc, fields);
}

/** The source document a sync entry describes: what both the server and a caller compose its text from. */
export function sourceDocument(d: SyncDocument): SourceDocument {
  return {
    id: d.id,
    uri: d.uri,
    path: d.id,
    version: d.version,
    ...(d.text !== undefined && { text: d.text }),
    ...(d.textInViews !== undefined && { textInViews: d.textInViews }),
    ...(d.passageTitle !== undefined && { passageTitle: d.passageTitle }),
    ...(d.fields !== undefined && { fields: d.fields }),
    ...(d.sidecar !== undefined && { sidecar: d.sidecar }),
    ...(d.provenance !== undefined && { provenance: d.provenance }),
  };
}

/** Polls a job until it is no longer running. */
export async function settled(
  status: () => Promise<IngestJobStatus>,
  { signal }: { signal?: AbortSignal } = {},
): Promise<IngestJobStatus> {
  for (let ms = 20; ; ms = Math.min(ms * 2, 2000)) {
    signal?.throwIfAborted();
    const found = await status();
    if (found.outcome !== "running") return found;
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

/** Waits for a job of an index: it ended, or was paused. */
export function waitForJob(
  index: Index,
  job: string,
  options: { signal?: AbortSignal } = {},
): Promise<IngestJobStatus> {
  if (!index.job) throw new GroveIndexError("invalid_input", "This index has no ingest jobs.");
  return settled(() => index.job!(job), options);
}

/** The request as JSON can hold it: what its views would `read`, in base64. */
export async function withoutReads(request: SyncRequest): Promise<SyncRequest> {
  const documents: SyncDocument[] = [];
  for (const doc of request.documents) {
    const views: SyncView[] = [];
    for (const { read, size: _size, ...view } of doc.content?.views ?? []) {
      const kind = modalityOf(view.kind);
      if (read && kind !== "text") view[kind] = toBase64(await read());
      views.push(view);
    }
    documents.push(doc.content ? { ...doc, content: { ...doc.content, views } } : doc);
  }
  return { ...request, documents };
}
