/**
 * A folder's conversions: each file that is not natively an image, audio or video is converted to a
 * canonical document through GroveConvert, or read by GroveIndex's own reader when it is plain text
 * or JSON. The source file is never kept. What is kept, under `<stateDir>/conversions`, is the
 * canonical document with its extracted assets, in a cache keyed by the file's sha256 and the
 * converter's id, revision and options, and a ledger of provenance per file (path, sha256, size,
 * media type, converter id and revision, warnings, error). Without a state directory both are in
 * memory. A converter that leaves the machine runs only when named.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import {
  available,
  cacheKey,
  type ConversionCache,
  ConvertError,
  type Converter,
  convert as groveConvert,
  defaultRegistry,
  detectMediaType,
  directoryCache,
  estimate,
  memoryCache,
  type Registry,
} from "@clockgrove/groveconvert";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { convert as readText } from "./canonical.ts";
import { missingPiece } from "./pieces.ts";
import { GroveIndexError } from "./errors.ts";
import type { ConversionForecast, ConversionStatus, Price } from "./contract.ts";
import { sha256Hex } from "./source.ts";

export interface ConversionOptions {
  /** GroveIndex's state directory; conversions and their ledger live under `<stateDir>/conversions`. In memory when absent. */
  stateDir?: string;
  /** Converters beyond GroveConvert's built-ins, such as a hosted one; one that leaves the machine runs only when named. */
  converters?: Converter[];
  /** Ids of converters to convert with, ahead of GroveConvert's own choice, for the media types they accept. */
  convertWith?: string[];
  /** Called once per file actually converted (not on a cache hit). */
  onConvert?: (path: string, converter: string) => void;
  /** Tesseract data the `liteparse` converter may OCR with; without it scanned pages and images yield no text. Nothing is downloaded. */
  ocr?: { tessdataPath: string; language?: string };
}

interface Problem {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

interface LedgerEntry {
  size: number;
  mtimeMs: number;
  sha256: string;
  mediaType?: string;
  converter?: string;
  revision?: string;
  key?: string;
  warnings: Problem[];
  error?: Problem;
}

interface Ledger {
  root: string;
  files: Record<string, LedgerEntry>;
}

interface ChosenConverter {
  id: string;
  revision: string;
  leavesMachine: boolean;
}

export interface FilePlan {
  mediaType?: string;
  sha256: string;
  size: number;
  converter?: ChosenConverter;
  key?: string;
  /** True when the converter OCRs this file: `liteparse` with OCR data given. */
  ocr?: boolean;
  error?: Problem;
}

export interface FileLoad {
  document?: CanonicalDocument;
  assets: Record<string, Uint8Array>;
  key?: string;
  plan: FilePlan;
}

export interface FileStat {
  size: number;
  mtimeMs: number;
}

const LITEPARSE = "liteparse";
const TEXT_READER: ChosenConverter = { id: "text", revision: "1", leavesMachine: false };
const TEXT_TYPES = new Set(["text/plain", "application/json"]);

const problem = (e: unknown): Problem =>
  e instanceof ConvertError
    ? { code: e.code, message: e.message }
    : { code: "convert_failed", message: e instanceof Error ? e.message : String(e) };

/** A liteparse that cannot load its native engine is a missing OCR piece, not a broken file. */
const failure = (e: unknown, converterId: string): Problem => {
  const p = problem(e);
  if (converterId !== LITEPARSE || !(e instanceof ConvertError) || e.code !== "unavailable") {
    return p;
  }
  const ocr = missingPiece("ocr");
  return { code: p.code, message: `${p.message} ${ocr.fix}`, details: ocr.details };
};

const sortedJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

/** Only the OCRing converter's options carry the OCR setting, so other conversions keep their keys. */
const optionsHashOf = (c: Converter | undefined, ocr?: ConversionOptions["ocr"]): string =>
  createHash("sha256")
    .update(
      sortedJson(
        c?.id === LITEPARSE && ocr
          ? { ...c.options, ocr: ocr.language ?? "eng" }
          : (c?.options ?? {}),
      ),
    )
    .digest("hex");

export function folderConversions(root: string, options: ConversionOptions = {}) {
  const absRoot = resolve(root);
  const { stateDir } = options;
  const extra = options.converters ?? [];
  const registry: Registry = defaultRegistry();
  for (const c of extra) registry.register(c);
  for (const id of options.convertWith ?? []) {
    if (registry.get(id) === undefined) {
      throw new GroveIndexError("invalid_input", `No converter "${id}" is registered.`, {
        hint: "Name a converter GroveConvert has or one passed in converters.",
        details: { converter: id },
      });
    }
  }
  const cache: ConversionCache =
    stateDir === undefined
      ? memoryCache()
      : directoryCache(join(stateDir, "conversions", "documents"));
  const ledgerPath =
    stateDir === undefined
      ? undefined
      : join(stateDir, "conversions", "folders", `${sha256Hex(absRoot)}.json`);

  // Keyed by paths from the folder: a prototype-free record, so a file named `__proto__` is just a key.
  const record = (from: object = {}): Record<string, LedgerEntry> =>
    Object.assign(Object.create(null) as Record<string, LedgerEntry>, from);

  let ledger: Ledger | undefined;
  let dirty = false;

  async function files(): Promise<Record<string, LedgerEntry>> {
    if (ledger === undefined) {
      ledger = { root: absRoot, files: record() };
      if (ledgerPath !== undefined) {
        try {
          const read = JSON.parse(await readFile(ledgerPath, "utf8")) as Ledger;
          if (read.files && typeof read.files === "object") ledger.files = record(read.files);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        }
      }
    }
    return ledger.files;
  }

  async function persist(): Promise<void> {
    if (!dirty || ledger === undefined || ledgerPath === undefined) return;
    await mkdir(join(ledgerPath, ".."), { recursive: true });
    const tmp = `${ledgerPath}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify(ledger)}\n`);
    await rename(tmp, ledgerPath);
    dirty = false;
  }

  let chosen = new Map<string, Promise<Converter>>();
  function choose(mediaType: string): Promise<Converter> {
    const hit = chosen.get(mediaType);
    if (hit) return hit;
    const named = options.convertWith?.find((id) => registry.get(id)?.accepts.includes(mediaType));
    const p = registry.select(mediaType, named);
    chosen.set(mediaType, p);
    return p;
  }

  const describeChoice = (c: Converter): ChosenConverter => ({
    id: c.id,
    revision: c.revision,
    leavesMachine: c.leavesMachine,
  });

  async function plan(relPath: string, abs: string, s: FileStat): Promise<FilePlan> {
    const entries = await files();
    const known = entries[relPath];
    let sha: string;
    let mediaType: string | undefined;
    let error: Problem | undefined;
    let bytes: Uint8Array | undefined;
    if (known && known.size === s.size && known.mtimeMs === s.mtimeMs) {
      sha = known.sha256;
      mediaType = known.mediaType;
      if (mediaType === undefined) error = known.error;
    } else {
      bytes = new Uint8Array(await readFile(abs));
      sha = sha256Hex(bytes);
      ({ mediaType, error } = await detect(relPath, bytes));
      entries[relPath] = {
        size: s.size,
        mtimeMs: s.mtimeMs,
        sha256: sha,
        ...(mediaType === undefined ? {} : { mediaType }),
        warnings: [],
        ...(error ? { error } : {}),
      };
      dirty = true;
    }
    const result: FilePlan = { sha256: sha, size: s.size };
    if (mediaType === undefined) {
      result.error = error ?? { code: "unsupported_media", message: "Unsupported media type" };
      return result;
    }
    result.mediaType = mediaType;
    let converter: ChosenConverter;
    let impl: Converter | undefined;
    if (TEXT_TYPES.has(mediaType)) converter = TEXT_READER;
    else {
      try {
        impl = await choose(mediaType);
      } catch (e) {
        result.error = problem(e);
        return result;
      }
      converter = describeChoice(impl);
    }
    result.converter = converter;
    result.key = cacheKey({
      source: sha,
      converter: converter.id,
      revision: converter.revision,
      options: optionsHashOf(impl, options.ocr),
    });
    if (impl?.id === LITEPARSE && options.ocr) result.ocr = true;
    const entry = entries[relPath];
    if (
      entry?.error &&
      entry.mediaType !== undefined &&
      entry.converter === converter.id &&
      entry.revision === converter.revision &&
      entry.sha256 === sha
    ) {
      result.error = entry.error;
    }
    return result;
  }

  async function detect(
    relPath: string,
    bytes: Uint8Array,
  ): Promise<{ mediaType?: string; error?: Problem }> {
    try {
      return { mediaType: await detectMediaType(bytes, relPath) };
    } catch (e) {
      if (e instanceof ConvertError && e.code === "unsupported_media") {
        if (e.details.mediaType === "text/plain") {
          return {
            mediaType:
              extname(relPath).toLowerCase() === ".json" ? "application/json" : "text/plain",
          };
        }
        return { error: problem(e) };
      }
      return { error: problem(e) };
    }
  }

  async function load(relPath: string, abs: string, s: FileStat): Promise<FileLoad> {
    const entries = await files();
    const bytes = new Uint8Array(await readFile(abs));
    const sha = sha256Hex(bytes);
    const known = entries[relPath];
    if (!known || known.sha256 !== sha || known.size !== bytes.length) {
      const detected = await detect(relPath, bytes);
      entries[relPath] = {
        size: bytes.length,
        mtimeMs: s.mtimeMs,
        sha256: sha,
        ...(detected.mediaType === undefined ? {} : { mediaType: detected.mediaType }),
        warnings: [],
        ...(detected.error ? { error: detected.error } : {}),
      };
      dirty = true;
    }
    const entry = entries[relPath] as LedgerEntry;
    entry.error = undefined;
    const p = await plan(relPath, abs, { size: entry.size, mtimeMs: entry.mtimeMs });
    if (p.error || !p.converter || !p.key || !p.mediaType) {
      entry.error = p.error;
      entry.warnings = [];
      dirty = true;
      return { assets: {}, plan: p };
    }
    const { converter, key, mediaType } = p;
    let document: CanonicalDocument;
    let assetBytes = new Map<string, Uint8Array>();
    try {
      const hit = await cache.get(key);
      if (hit) {
        document = hit.document;
        assetBytes = hit.assets ?? assetBytes;
      } else {
        if (converter === TEXT_READER) {
          document = readText(relPath, bytes, mediaType);
        } else {
          const done = await groveConvert(bytes, {
            name: relPath,
            assets: true,
            converter: converter.id,
            converters: extra,
            ...(options.ocr ? { ocr: options.ocr } : {}),
          });
          document = done.document;
          assetBytes = done.assets;
        }
        await cache.set(key, { document, assets: assetBytes });
        options.onConvert?.(relPath, converter.id);
      }
    } catch (e) {
      const error = failure(e, converter.id);
      entry.error = error;
      entry.warnings = [];
      entry.converter = converter.id;
      entry.revision = converter.revision;
      delete entry.key;
      dirty = true;
      return { assets: {}, plan: { ...p, error } };
    }
    const assets: Record<string, Uint8Array> = {};
    for (const a of document.assets ?? []) {
      const b = a.sha256 === undefined ? undefined : assetBytes.get(a.sha256);
      if (b) assets[a.id] = b;
    }
    entry.converter = converter.id;
    entry.revision = converter.revision;
    entry.key = key;
    const ocrPiece = missingPiece("ocr");
    entry.warnings = (document.warnings ?? []).map((w) =>
      w.code === "needs_ocr" && !options.ocr
        ? { code: w.code, message: `${w.message} ${ocrPiece.fix}`, details: ocrPiece.details }
        : { code: w.code, message: w.message },
    );
    delete entry.error;
    dirty = true;
    return { document, assets, key, plan: p };
  }

  async function forecast(
    items: { id: string; relPath: string; abs: string; stat: FileStat }[],
  ): Promise<ConversionForecast> {
    const entries = await files();
    const out: ConversionForecast = { files: 0, pages: 0, hosted: [], ids: [] };
    const hosted = new Map<
      string,
      { files: number; pages: number; usd: number; unknown: boolean }
    >();
    for (const item of items) {
      const p = await plan(item.relPath, item.abs, item.stat);
      // A file whose conversion failed is converted again by the next index, so it is counted.
      if (!p.converter || !p.key) continue;
      if (entries[item.relPath]?.key === p.key && (await cache.get(p.key))) continue;
      let pages = 1;
      let price: Price | undefined;
      if (p.converter !== TEXT_READER) {
        const bytes = new Uint8Array(await readFile(item.abs));
        try {
          const est = await estimate(bytes, {
            name: item.relPath,
            converter: p.converter.id,
            converters: extra,
          });
          pages = est.pages;
          price =
            est.price === undefined || est.price === "unknown" ? "unknown" : { usd: est.price.usd };
        } catch {
          pages = 1;
          price = "unknown";
        }
      }
      out.files++;
      out.pages += pages;
      out.ids.push(item.id);
      if (p.converter.leavesMachine) {
        const h = hosted.get(p.converter.id) ?? { files: 0, pages: 0, usd: 0, unknown: false };
        h.files++;
        h.pages += pages;
        if (price && price !== "unknown") h.usd += price.usd;
        else h.unknown = true;
        hosted.set(p.converter.id, h);
      }
    }
    for (const [converter, h] of hosted) {
      out.hosted.push({
        converter,
        files: h.files,
        pages: h.pages,
        price: h.unknown ? "unknown" : { usd: h.usd },
      });
    }
    return out;
  }

  /** The current revision of the converter that made this conversion, when it differs from the one recorded. */
  function revisedTo(e: LedgerEntry): string | undefined {
    if (!e.converter || !e.revision || !e.mediaType) return undefined;
    const current =
      e.converter === TEXT_READER.id && TEXT_TYPES.has(e.mediaType)
        ? TEXT_READER.revision
        : registry.get(e.converter)?.revision;
    return current === undefined || current === e.revision ? undefined : current;
  }

  async function status(): Promise<ConversionStatus> {
    const entries = await files();
    const avail = await available();
    const converters = [...avail.converters];
    for (const c of extra) {
      if (!converters.includes(c.id) && (await c.available())) converters.push(c.id);
    }
    const recorded = new Set(
      Object.values(entries).flatMap((e) => (e.mediaType ? [e.mediaType] : [])),
    );
    const nativeLiteparse = converters.includes(LITEPARSE);
    const missing = avail.missing
      .filter((m) => !(nativeLiteparse && m.converter === "liteparse-wasm"))
      .filter((m) => {
        const accepts = registry.get(m.converter)?.accepts ?? [];
        return accepts.some((t) => recorded.has(t));
      })
      .map((m) => ({
        converter: m.converter,
        peer: m.name,
        version: m.version,
        install: m.install,
        ...(m.error === undefined ? {} : { reason: m.error }),
      }));
    const warnings: ConversionStatus["warnings"] = [];
    const stale: ConversionStatus["stale"] = [];
    for (const [relPath, e] of Object.entries(entries)) {
      const present = await stat(join(absRoot, relPath)).then(
        () => true,
        () => false,
      );
      if (present) {
        if (e.error) warnings.push({ id: relPath, ...e.error });
        for (const w of e.warnings) {
          warnings.push({ id: relPath, ...w, ...(e.converter ? { converter: e.converter } : {}) });
        }
      }
      const revision = revisedTo(e);
      if (revision === undefined || !e.converter || !e.revision) continue;
      const kept = `${e.converter}@${e.revision}`;
      const current = `${e.converter}@${revision}`;
      stale.push({
        id: relPath,
        converter: e.converter,
        revision: e.revision,
        current,
        reason: present ? "converter_revised" : "source_missing",
        message: present
          ? `Converted by ${kept}; the next index re-converts it with ${current}.`
          : `The source at ${relPath} is gone, so the conversion by ${kept} is kept, not redone with ${current}.`,
      });
    }
    return { converters, missing, warnings, stale };
  }

  async function prune(presentPaths: Set<string>): Promise<void> {
    const entries = await files();
    for (const [relPath, e] of Object.entries(entries)) {
      if (presentPaths.has(relPath)) continue;
      if (revisedTo(e) === undefined) {
        delete entries[relPath];
        dirty = true;
      }
    }
    chosen = new Map();
    await persist();
  }

  return { plan, load, forecast, status, prune, persist };
}
