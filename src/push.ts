/**
 * The canonical document: what GroveIndex makes of markdown or file bytes an agent hands it, so
 * every backend indexes the same views under the same version.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { PutDocument, PutOptions } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import {
  checkDocument,
  type LoadedDocument,
  type LoadedView,
  sha256Hex,
  type SourceDocument,
} from "./source.ts";
import type { Fields, Provenance } from "./store.ts";

export const DEFAULT_BODY_LIMIT = 256 * 1024 * 1024;

/** The media types GroveIndex reads, by the kind of body they are. */
export const READABLE_MEDIA = {
  text: ["text/markdown", "text/plain", "application/json"],
  image: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  audio: ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/ogg"],
} as const;

const EXTENSIONS: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".flac": "audio/flac",
  ".ogg": "audio/ogg",
};

const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

const bare = (mediaType: string): string => mediaType.split(";")[0]?.trim().toLowerCase() ?? "";

function bodyKind(id: string, mediaType: string): "text" | "image" | "audio" {
  const type = bare(mediaType);
  for (const kind of ["text", "image", "audio"] as const) {
    if ((READABLE_MEDIA[kind] as readonly string[]).includes(type)) return kind;
  }
  throw new GroveIndexError("unsupported_media", `GroveIndex cannot read ${type} yet.`, {
    details: { id, mediaType: type },
  });
}

function checkSize(id: string, size: number, limit: number): void {
  if (size > limit) {
    throw invalid(`Document "${id}" is ${size} bytes, over the limit of ${limit} bytes.`, {
      id,
      size,
      limit,
    });
  }
}

/** Every key a put document may carry; any other is refused, as the wire and MCP schemas refuse it. */
const PUT_KEYS = [
  "id",
  "markdown",
  "bytes",
  "mediaType",
  "file",
  "uri",
  "fields",
  "metadata",
  "anchors",
  "screenshot",
  "collection",
  "via",
  "sourceUri",
  "retrievedAt",
] as const satisfies readonly (keyof PutDocument)[];
type MissingPutKey = Exclude<keyof PutDocument, (typeof PUT_KEYS)[number]>;
const _allPutKeys: [MissingPutKey] extends [never] ? true : MissingPutKey = true;
const PUT_KEY_SET: ReadonlySet<string> = new Set(PUT_KEYS);

function checkShape(doc: PutDocument): void {
  if (typeof doc?.id !== "string" || doc.id === "") {
    throw invalid("A document needs a non-empty id.");
  }
  const unknown = Object.keys(doc).filter((k) => !PUT_KEY_SET.has(k));
  if (unknown.length > 0) {
    throw invalid(`Document "${doc.id}" has unrecognized keys: ${unknown.join(", ")}.`, {
      id: doc.id,
      keys: unknown,
    });
  }
  const bodies = [doc.markdown, doc.bytes, doc.file].filter((b) => b !== undefined).length;
  if (bodies !== 1) {
    throw invalid(`Document "${doc.id}" needs exactly one of markdown, bytes and file.`, {
      id: doc.id,
    });
  }
  if (doc.bytes !== undefined && doc.mediaType === undefined) {
    throw invalid(`Document "${doc.id}" has bytes and needs a mediaType.`, { id: doc.id });
  }
}

/** Turns a document given as a `file` into one given as `bytes` and `mediaType`; any other document is returned as is. */
export async function readPutFile(
  doc: PutDocument,
  limit: number = DEFAULT_BODY_LIMIT,
): Promise<PutDocument> {
  checkShape(doc);
  const path = doc.file;
  if (path === undefined) return doc;
  const mediaType =
    doc.mediaType ?? EXTENSIONS[extname(path).toLowerCase()] ?? "application/octet-stream";
  bodyKind(doc.id, mediaType);
  let bytes: Buffer;
  try {
    checkSize(doc.id, (await stat(path)).size, limit);
    bytes = await readFile(path);
  } catch (e) {
    if (e instanceof GroveIndexError) throw e;
    throw invalid(`Document "${doc.id}": cannot read the file ${path}.`, {
      id: doc.id,
      file: path,
    });
  }
  checkSize(doc.id, bytes.length, limit);
  const { file: _file, ...rest } = doc;
  return { ...rest, bytes: bytes.toString("base64"), mediaType };
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sorted)
    : value !== null && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .filter(([, v]) => v !== undefined)
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([k, v]) => [k, sorted(v)]),
        )
      : value;

const sha = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

/** The source document and loaded content of a pushed document (its file already read). */
export function canonicalize(
  doc: PutDocument,
  fields: Fields,
  options: PutOptions = {},
  limit: number = DEFAULT_BODY_LIMIT,
): { source: SourceDocument; loaded: LoadedDocument } {
  checkShape(doc);
  if (doc.file !== undefined) throw invalid(`Document "${doc.id}" still names a file.`);
  const mediaType =
    doc.markdown !== undefined ? (doc.mediaType ?? "text/markdown") : (doc.mediaType as string);
  const kind = bodyKind(doc.id, mediaType);
  const body =
    doc.markdown !== undefined
      ? new Uint8Array(Buffer.from(doc.markdown, "utf8"))
      : new Uint8Array(Buffer.from(doc.bytes as string, "base64"));
  checkSize(doc.id, body.length, limit);
  const screenshot =
    doc.screenshot === undefined
      ? undefined
      : new Uint8Array(Buffer.from(doc.screenshot, "base64"));
  if (screenshot !== undefined) checkSize(doc.id, screenshot.length, limit);

  const views: LoadedView[] = [];
  if (kind === "image") views.push({ view: "", kind: "image", image: body });
  if (kind === "audio") views.push({ view: "", kind: "audio", audio: body });
  (doc.anchors ?? []).forEach((a, i) =>
    views.push({ view: `a${i}`, kind: "text", anchor: a.anchor, text: a.text }),
  );
  if (screenshot !== undefined)
    views.push({ view: "screenshot", kind: "image", image: screenshot });

  const uri = doc.uri ?? doc.sourceUri ?? doc.id;
  const version = sha256Hex(
    JSON.stringify(
      sorted({
        id: doc.id,
        uri,
        mediaType: bare(mediaType),
        body: sha(body),
        fields: doc.fields,
        metadata: doc.metadata,
        anchors: doc.anchors,
        screenshot: screenshot === undefined ? undefined : sha(screenshot),
      }),
    ),
  );

  const provenance: Omit<Provenance, "origin"> = {
    ...(doc.via !== undefined && { via: doc.via }),
    ...(doc.sourceUri !== undefined && { sourceUri: doc.sourceUri }),
    ...(doc.retrievedAt !== undefined && { retrievedAt: doc.retrievedAt }),
    pushedAt: new Date().toISOString(),
    ...(options.client !== undefined && { client: options.client }),
  };
  const source: SourceDocument = {
    id: doc.id,
    uri,
    path: doc.id,
    version,
    ...(kind === "text" && { text: Buffer.from(body).toString("utf8") }),
    ...(doc.fields !== undefined && { fields: doc.fields }),
    provenance,
    ...(doc.metadata !== undefined && { metadata: doc.metadata }),
  };
  checkDocument(source, fields);
  // The version covers the body and everything around it, so a change to any of them rewrites the rows.
  return { source, loaded: { bytes: body, sha256: version, views } };
}
