/**
 * How a client sends the media of documents to a server: in parts of raw bytes, each its own
 * request, ahead of the `sync` that names them. It holds one part at a time. Loads no `node:`
 * module, as the client does not.
 */
import type { IngestJobStatus } from "./contract/jobs.ts";
import type { SyncDocument, SyncView } from "./contract/sync.ts";
import { GroveIndexError } from "./errors.ts";
import { fromBase64, modalityOf, toBase64 } from "./portable.ts";
import type { UnreadDocument } from "./source.ts";

/** The bytes a part holds at most, unless the server takes fewer or one view has more. */
const PART_BYTES = 8 * 1024 * 1024;

export async function sha256Hex(bytes: Uint8Array | string): Promise<string> {
  const data = typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the sender needs of the server. */
export interface PartsServer {
  /** The most bytes of one part. */
  limit: number;
  /** Whether the server holds the vector of a view already, by kind and hash. */
  held(kind: "image" | "audio" | "video", sha256: string): boolean;
  /** Whether the server has the part. */
  has(part: string): Promise<boolean>;
  put(part: string, bytes: Uint8Array): Promise<void>;
}

type Failed = IngestJobStatus["errors"][number];

/** A failure that is about one document and not about the server or the run. */
export const isDocumentFailure = (error: unknown): error is GroveIndexError =>
  error instanceof GroveIndexError &&
  [
    "decode_failed",
    "payload_too_large",
    "invalid_input",
    "unsupported_media",
    "disk_full",
  ].includes(error.code);

export const failureOf = (id: string, error: GroveIndexError): Failed => ({
  id,
  error: {
    code: error.code,
    message: error.message,
    ...(error.hint !== undefined && { hint: error.hint }),
  },
});

/** Whether an error says that a view can't be read, not that its reader can't run. */
const unreadable = (error: unknown): error is GroveIndexError =>
  error instanceof GroveIndexError &&
  error.code === "decode_failed" &&
  error.details.started !== false;

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const whole = new Uint8Array(chunks.reduce((sum, c) => sum + c.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return whole;
}

export interface SentInParts {
  /** The documents as the `sync` names them: every media view in a part, none with bytes. */
  documents: SyncDocument[];
  unread: UnreadDocument[];
  /** Documents that could not be sent. They are listed without content, so the index keeps what it has. */
  errors: Failed[];
}

/** Sends the media of `documents` and answers them as the `sync` is to carry them. */
export async function sendInParts(
  documents: SyncDocument[],
  server: PartsServer,
): Promise<SentInParts> {
  const target = Math.min(PART_BYTES, server.limit);
  const unread: UnreadDocument[] = [];
  const errors: Failed[] = [];
  const send = async (chunks: Uint8Array[]) => {
    const bytes = concat(chunks);
    const part = await sha256Hex(bytes);
    if (!(await server.has(part))) await server.put(part, bytes);
    return part;
  };
  const out: SyncDocument[] = [];
  for (const doc of documents) {
    const content = doc.content;
    if (!content) {
      out.push(doc);
      continue;
    }
    const { content: _content, ...listed } = doc;
    try {
      const views: (SyncView | undefined)[] = [];
      let filling: { slot: number; view: SyncView; bytes: Uint8Array }[] = [];
      let filled = 0;
      const flush = async () => {
        if (!filling.length) return;
        const group = filling;
        filling = [];
        filled = 0;
        const part = await send(group.map((g) => g.bytes));
        let at = 0;
        for (const { slot, view, bytes } of group) {
          views[slot] = { ...view, part, at, bytes: bytes.length };
          at += bytes.length;
        }
      };
      let failed: GroveIndexError | undefined;
      for (const sent of content.views) {
        const { read, size: _size, image: _image, audio: _audio, video: _video, ...view } = sent;
        const kind = modalityOf(sent.kind);
        const inline = kind === "text" ? undefined : sent[kind];
        if (kind === "text" || sent.part !== undefined || (!read && inline === undefined)) {
          views.push(view);
          continue;
        }
        if (server.held(kind, sent.sha256)) {
          views.push(view);
          continue;
        }
        let bytes: Uint8Array;
        try {
          bytes = read ? await read() : fromBase64(inline as string);
        } catch (error) {
          if (!unreadable(error)) throw error;
          failed = error;
          continue;
        }
        if (bytes.length > server.limit)
          throw new GroveIndexError(
            "payload_too_large",
            `View "${sent.view}" of "${doc.id}" is ${bytes.length} bytes, over the server's limit of ${server.limit} for one part.`,
            { details: { id: doc.id, view: sent.view, size: bytes.length, limit: server.limit } },
          );
        if (filled > 0 && filled + bytes.length > target) await flush();
        filling.push({ slot: views.length, view, bytes });
        views.push(undefined);
        filled += bytes.length;
      }
      await flush();
      const again = failed && ["changed", "not_opened"].includes(String(failed.details.reason));
      if (failed)
        unread.push({
          id: doc.id,
          code: failed.code,
          message: failed.message,
          ...(again && { again: true as const }),
        });
      out.push({
        ...doc,
        // As a source keeps a document that is to be read again, and one that lacks a view.
        version: again ? `${doc.version}:unread` : doc.version,
        content: {
          ...content,
          sha256: failed ? await sha256Hex(`unread:${content.sha256}`) : content.sha256,
          views: views as SyncView[],
        },
      });
    } catch (error) {
      if (!isDocumentFailure(error)) throw error;
      errors.push(failureOf(doc.id, error));
      out.push(listed);
    }
  }
  return {
    documents: out,
    unread,
    errors,
  };
}

/**
 * The documents with what their views would `read` as base64, for a server that takes no parts. A
 * view that can't be read is left out, and its document reported.
 */
export async function withBase64(
  documents: SyncDocument[],
): Promise<{ documents: SyncDocument[]; unread: UnreadDocument[] }> {
  const unread: UnreadDocument[] = [];
  const out: SyncDocument[] = [];
  for (const doc of documents) {
    if (!doc.content?.views.some((v) => v.read)) {
      out.push(doc);
      continue;
    }
    const views: SyncView[] = [];
    let failed: GroveIndexError | undefined;
    for (const { read, size: _size, ...view } of doc.content.views) {
      const kind = modalityOf(view.kind);
      try {
        if (read && kind !== "text" && view[kind] === undefined)
          view[kind] = toBase64(await read());
        views.push(view);
      } catch (error) {
        if (!unreadable(error)) throw error;
        failed = error;
      }
    }
    const again = failed && ["changed", "not_opened"].includes(String(failed.details.reason));
    if (failed)
      unread.push({
        id: doc.id,
        code: failed.code,
        message: failed.message,
        ...(again && { again: true as const }),
      });
    out.push({
      ...doc,
      version: again ? `${doc.version}:unread` : doc.version,
      content: {
        ...doc.content,
        sha256: failed ? await sha256Hex(`unread:${doc.content.sha256}`) : doc.content.sha256,
        views,
      },
    });
  }
  return { documents: out, unread };
}
