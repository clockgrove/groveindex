/**
 * The canonical document: what GroveIndex makes of markdown or file bytes an agent hands it, so
 * every backend indexes the same views under the same version.
 */
import { missingMedia, textImage } from "./text-image.ts";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { readInside } from "./inside.ts";
import { basename } from "node:path";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { ConvertError } from "@clockgrove/groveconvert";
import type { PutDocument, PutOptions } from "./contract/documents.ts";
import { type Cut, documentWarnings } from "./cut.ts";
import { GroveIndexError } from "./errors.ts";
import { detectFile, readDocument } from "./parser.ts";
import { neverStarted } from "./sandbox.ts";
import {
  checkDocument,
  type LoadedDocument,
  type LoadedView,
  type ReadProblem,
  sha256Hex,
  type SourceDocument,
} from "./source.ts";
import type { PassageModel } from "./passages.ts";
import { modalityOf } from "./portable.ts";
import { viewsOf } from "./views.ts";
import type { Fields, Provenance } from "./store.ts";

export const DEFAULT_BODY_LIMIT = 256 * 1024 * 1024;

/** The images indexed as pictures. */
const IMAGES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

const invalid = (message: string, details?: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("invalid_input", message, details === undefined ? {} : { details });

const bare = (mediaType: string): string => mediaType.split(";")[0]?.trim().toLowerCase() ?? "";

function textConverter(type: string) {
  if (type === "text/plain") return "text" as const;
  if (type === "text/markdown") return "markdown" as const;
  return undefined;
}

/** Images and sound are indexed as themselves. GroveConvert reads everything else, or refuses it. */
function bodyKind(mediaType: string): "text" | "image" | "audio" {
  const type = bare(mediaType);
  if (IMAGES.has(type)) return "image";
  return type.startsWith("audio/") ? "audio" : "text";
}

/** Runs GroveConvert on a document's bytes, with its refusal as GroveIndex's own error. */
async function reading<T>(id: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (neverStarted(error)) {
      const { code, message, details } = error as GroveIndexError;
      throw new GroveIndexError(code, `Document "${id}": ${message}`, {
        hint: "A server reads files in a Linux sandbox (docs/server.md#ffmpeg-sandbox). Text you already have can go in `markdown`.",
        details: { ...details, id },
        cause: error,
      });
    }
    if (!(error instanceof ConvertError)) throw error;
    const unsupported = error.code === "unsupported_media" || error.code === "converter_missing";
    throw new GroveIndexError(
      unsupported ? "unsupported_media" : "decode_failed",
      `Document "${id}": ${error.message}`,
      { details: { ...error.details, id, reason: error.code }, cause: error },
    );
  }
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

/**
 * Refuses an id that is none, that no file can hold: one with half a surrogate pair, or that no
 * filter can name: one with a NUL character.
 */
export function checkId(id: unknown): void {
  if (typeof id !== "string" || id === "") throw invalid("A document needs a non-empty id.");
  if (!id.isWellFormed())
    throw invalid("A document's id holds half a surrogate pair, which is no character.", { id });
  if (id.includes("\0"))
    throw invalid("A document's id holds a NUL character, which no filter can name.", { id });
}

function checkShape(doc: PutDocument): void {
  checkId(doc?.id);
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
  within?: string[],
  destination: "local" | "bytes" = "local",
): Promise<{ doc: PutDocument; sourcePath?: string }> {
  checkShape(doc);
  const path = doc.file;
  if (path === undefined) return { doc };
  let bytes: Buffer;
  try {
    if (within) bytes = await readInside(path, within, (size) => checkSize(doc.id, size, limit));
    else {
      checkSize(doc.id, (await stat(path)).size, limit);
      bytes = await readFile(path);
    }
  } catch (e) {
    if (e instanceof GroveIndexError) throw e;
    throw invalid(`Document "${doc.id}": cannot read the file ${path}.`, {
      id: doc.id,
      file: path,
    });
  }
  checkSize(doc.id, bytes.length, limit);
  let mediaType = doc.mediaType;
  if (mediaType === undefined) {
    mediaType = await reading(doc.id, () => detectFile(new Uint8Array(bytes), basename(path)));
  } else if (destination === "bytes" && textConverter(bare(mediaType))) {
    // A caller sending only bytes loses the path that would trigger detection.
    const hints = { mediaType: bare(mediaType) };
    try {
      const detected = await detectFile(new Uint8Array(bytes), "", hints);
      if (detected !== hints.mediaType) mediaType = detected;
    } catch (error) {
      // Let conversion report unreadable text against its own document in a job.
      if (!(error instanceof ConvertError)) throw error;
    }
  }
  const { file: _file, ...rest } = doc;
  return { doc: { ...rest, bytes: bytes.toString("base64"), mediaType }, sourcePath: path };
}

/** Read a client-side file before sending it as bytes. */
export async function readPutFile(
  doc: PutDocument,
  limit: number = DEFAULT_BODY_LIMIT,
): Promise<PutDocument> {
  return (await readPut(doc, limit, undefined, "bytes")).doc;
}

/** Internal marker for bytes the server read by hash. Never accepted from the wire. */
export const resolvedBlob = Symbol("resolvedBlob");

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
  fetched = false,
) {
  checkShape(doc);
  if (doc.file !== undefined) throw invalid(`Document "${doc.id}" still names a file.`);
  const mediaType =
    doc.document !== undefined
      ? "application/json"
      : doc.markdown !== undefined
        ? (doc.mediaType ?? "text/markdown")
        : (doc.mediaType as string);
  const kind = doc.document !== undefined ? "text" : bodyKind(mediaType);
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

  return {
    doc,
    fields,
    options,
    limit,
    sourcePath,
    fetched: fetched || resolvedBlob in doc,
    model,
    mediaType,
    kind,
    body,
    screenshot,
    assets,
  };
}

/** The source document and loaded content of a pushed document (its file already read). */
export async function canonicalizePut(...args: Parameters<typeof prepare>) {
  const input = prepare(...args);
  const { doc, kind, body, assets } = input;
  if (
    textImage() &&
    (/^(image|audio|video)\//.test(bare(input.mediaType)) || doc.screenshot !== undefined)
  )
    throw missingMedia();
  if (kind !== "text") return finish(input);
  const type = bare(input.mediaType);
  // Only inline text chooses a converter. A file or fetched source can be mislabelled.
  const converter =
    input.sourcePath === undefined && !input.fetched ? textConverter(type) : undefined;
  const hints = { mediaType: type === "text/srt" ? "application/x-subrip" : type };
  const pushed =
    doc.document !== undefined
      ? { canonical: doc.document }
      : doc.markdown !== undefined && type === "text/markdown"
        ? { markdown: doc.markdown }
        : { bytes: body, hints, converter };
  const {
    document,
    assets: found,
    cut,
  } = await reading(doc.id, () => readDocument(pushed, doc.id, input.model, input.limit));
  for (const { id, sha256 } of document.assets) {
    const bytes = sha256 === undefined ? undefined : found.get(sha256);
    if (bytes) assets[id] = bytes;
  }
  return finish(input, document, cut);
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
  canonical?: CanonicalDocument,
  cut?: Cut,
): { source: SourceDocument; loaded: LoadedDocument; warnings: ReadProblem[] } {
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
  if (canonical !== undefined) views.push(...viewsOf(canonical, assets, doc.id, model, cut));
  if (screenshot !== undefined)
    views.push({ view: "screenshot", kind: "image", image: screenshot });

  if (textImage() && views.some((v) => modalityOf(v.kind) !== "text")) throw missingMedia();
  const uri = doc.uri ?? doc.sourceUri ?? doc.id;
  const version = sha256Hex(
    JSON.stringify(
      sorted({
        id: doc.id,
        uri,
        mediaType: bare(mediaType),
        body: canonical === undefined ? sha(body) : undefined,
        canonical,
        attachments: canonical?.children?.length || undefined,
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
  const warnings = canonical === undefined ? [] : documentWarnings(canonical);
  return { source, loaded: { bytes: body, sha256: version, views }, warnings };
}
