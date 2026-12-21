/**
 * The canonical document: what GroveIndex makes of markdown or file bytes an agent hands it, so
 * every backend indexes the same views under the same version.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import type { PutDocument, PutOptions } from "./contract.ts";
import { checkCanonical, convert, wrapText } from "./canonical.ts";
import { GroveIndexError } from "./errors.ts";
import { readTextInSandbox } from "./parser.ts";
import { inServer } from "./sandbox.ts";
import {
  checkDocument,
  type LoadedDocument,
  type LoadedView,
  sha256Hex,
  type SourceDocument,
} from "./source.ts";
import type { PassageModel } from "./passages.ts";
import { viewsOf } from "./views.ts";
import type { Fields, Provenance } from "./store.ts";

export const DEFAULT_BODY_LIMIT = 256 * 1024 * 1024;

/** The media types GroveIndex reads, by the kind of body they are. */
export const READABLE_MEDIA = {
  text: [
    "text/markdown",
    "text/plain",
    "application/json",
    "text/csv",
    "text/vtt",
    "application/x-subrip",
    "text/srt",
  ],
  image: ["image/png", "image/jpeg", "image/webp", "image/gif"],
  audio: ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/ogg"],
} as const;

const EXTENSIONS: Record<string, string> = {
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".txt": "text/plain",
  ".json": "application/json",
  ".csv": "text/csv",
  ".vtt": "text/vtt",
  ".srt": "application/x-subrip",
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
    throw new GroveIndexError(
      "payload_too_large",
      `Document "${id}" is ${size} bytes, over the limit of ${limit} bytes.`,
      { details: { id, size, limit } },
    );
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
  "document",
  "assetBytes",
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
  const bodies = [doc.markdown, doc.bytes, doc.file, doc.document].filter(
    (b) => b !== undefined,
  ).length;
  if (bodies !== 1) {
    throw invalid(`Document "${doc.id}" needs exactly one of markdown, bytes, file and document.`, {
      id: doc.id,
    });
  }
  if (doc.document !== undefined && doc.mediaType !== undefined) {
    throw invalid(`Document "${doc.id}" has a document, whose metadata names its media type.`, {
      id: doc.id,
    });
  }
  if (doc.bytes !== undefined && doc.mediaType === undefined) {
    throw invalid(`Document "${doc.id}" has bytes and needs a mediaType.`, { id: doc.id });
  }
}

/** Turns a document given as a `file` into one given as `bytes` and `mediaType`, and says the path it read; any other document is returned as is. */
export async function readPut(
  doc: PutDocument,
  limit: number = DEFAULT_BODY_LIMIT,
): Promise<{ doc: PutDocument; sourcePath?: string }> {
  checkShape(doc);
  const path = doc.file;
  if (path === undefined) return { doc };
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
  return { doc: { ...rest, bytes: bytes.toString("base64"), mediaType }, sourcePath: path };
}

/** As `readPut`, for a caller that needs only the document. */
export async function readPutFile(
  doc: PutDocument,
  limit: number = DEFAULT_BODY_LIMIT,
): Promise<PutDocument> {
  return (await readPut(doc, limit)).doc;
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

const decode = (base64: string): Uint8Array => new Uint8Array(Buffer.from(base64, "base64"));

function prepare(
  doc: PutDocument,
  fields: Fields,
  options: PutOptions = {},
  limit: number = DEFAULT_BODY_LIMIT,
  sourcePath?: string,
  model?: PassageModel,
) {
  checkShape(doc);
  if (doc.file !== undefined) throw invalid(`Document "${doc.id}" still names a file.`);
  const mediaType =
    doc.document !== undefined
      ? "application/json"
      : doc.markdown !== undefined
        ? (doc.mediaType ?? "text/markdown")
        : (doc.mediaType as string);
  const kind = doc.document !== undefined ? "text" : bodyKind(doc.id, mediaType);
  const body =
    doc.document !== undefined
      ? new Uint8Array(Buffer.from(JSON.stringify(doc.document), "utf8"))
      : doc.markdown !== undefined
        ? new Uint8Array(Buffer.from(doc.markdown, "utf8"))
        : decode(doc.bytes as string);
  checkSize(doc.id, body.length, limit);
  const screenshot = doc.screenshot === undefined ? undefined : decode(doc.screenshot);
  if (screenshot !== undefined) checkSize(doc.id, screenshot.length, limit);
  const assets: Record<string, Uint8Array> = {};
  let assetTotal = 0;
  for (const [assetId, data] of Object.entries(doc.assetBytes ?? {})) {
    assets[assetId] = decode(data);
    assetTotal += assets[assetId].length;
  }
  checkSize(doc.id, assetTotal, limit);

  return { doc, fields, options, sourcePath, model, mediaType, kind, body, screenshot, assets };
}

/** The source document and loaded content of a pushed document (its file already read). */
export function canonicalize(...args: Parameters<typeof prepare>) {
  const input = prepare(...args);
  const { doc, kind, body, mediaType } = input;
  return finish(
    input,
    kind === "text" && doc.document === undefined
      ? convert(doc.id, body, bare(mediaType))
      : undefined,
  );
}

export async function canonicalizePut(...args: Parameters<typeof prepare>) {
  if (!inServer()) return canonicalize(...args);
  const input = prepare(...args);
  const { doc, kind, body, mediaType } = input;
  if (kind !== "text" || doc.document !== undefined) return finish(input);
  const type = bare(mediaType);
  return finish(
    input,
    type === "text/markdown" || type === "text/plain"
      ? wrapText(doc.id, body, type)
      : await readTextInSandbox(doc.id, body, type),
  );
}

function finish(
  {
    doc,
    fields,
    options,
    sourcePath,
    model,
    mediaType,
    kind,
    body,
    screenshot,
    assets,
  }: ReturnType<typeof prepare>,
  text?: CanonicalDocument,
): { source: SourceDocument; loaded: LoadedDocument } {
  const canonical = doc.document !== undefined ? checkCanonical(doc.id, doc.document) : text;
  if (doc.assetBytes !== undefined) {
    const known = new Set((canonical?.assets ?? []).map((a) => a.id));
    const stray = Object.keys(assets).filter((k) => !known.has(k));
    if (stray.length > 0) {
      throw invalid(`Document "${doc.id}" has bytes for unknown assets: ${stray.join(", ")}.`, {
        id: doc.id,
        assets: stray,
      });
    }
  }

  const views: LoadedView[] = [];
  if (kind === "image") views.push({ view: "", kind: "image", image: body });
  if (kind === "audio") views.push({ view: "", kind: "audio", audio: body });
  if (canonical !== undefined) views.push(...viewsOf(canonical, assets, doc.id, model));
  if (screenshot !== undefined)
    views.push({ view: "screenshot", kind: "image", image: screenshot });

  const uri = doc.uri ?? doc.sourceUri ?? doc.id;
  const version = sha256Hex(
    JSON.stringify(
      sorted({
        id: doc.id,
        uri,
        mediaType: bare(mediaType),
        body: canonical === undefined ? sha(body) : undefined,
        canonical,
        assets:
          doc.assetBytes === undefined
            ? undefined
            : Object.fromEntries(Object.entries(assets).map(([k, v]) => [k, sha(v)])),
        fields: doc.fields,
        metadata: doc.metadata,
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
    ...(sourcePath !== undefined && { sourcePath }),
    sha256: sha(body),
    size: body.length,
    mediaType: bare(mediaType),
    ...(canonical !== undefined && {
      converter: {
        id: `${canonical.producer.name}/${canonical.producer.converter}`,
        revision: canonical.producer.version,
      },
    }),
  };
  const source: SourceDocument = {
    id: doc.id,
    uri,
    path: doc.id,
    version,
    ...(canonical !== undefined && { text: canonical.markdown, textInViews: true }),
    ...(doc.fields !== undefined && { fields: doc.fields }),
    provenance,
    ...(doc.metadata !== undefined && { metadata: doc.metadata }),
  };
  checkDocument(source, fields);
  // The version covers the body and everything around it, so a change to any of them rewrites the rows.
  return { source, loaded: { bytes: body, sha256: version, views } };
}
