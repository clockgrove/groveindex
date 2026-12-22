/**
 * A folder's conversions: each file that is not natively an image, audio or video is converted to a
 * canonical document through GroveConvert, or read by GroveIndex's own reader when it is plain text
 * or JSON. The source file is never kept. What is kept, under `<stateDir>/conversions`, is the
 * canonical document with its extracted assets, in a cache keyed by the file's sha256 and the
 * converter's id, revision and options, and a ledger of provenance per file (path, sha256, size,
 * media type, converter id and revision, warnings, error). Without a state directory both are in
 * memory. A converter that leaves the machine runs only when named.
 */
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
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
import groveConvertPackage from "@clockgrove/groveconvert/package.json" with { type: "json" };
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { convert as readText } from "./canonical.ts";
import { GroveIndexError } from "./errors.ts";
import type { Retention } from "./hosted/route.ts";
import type { ConversionForecast, ConversionStatus, Price } from "./contract.ts";
import {
  convertInSandbox,
  detectInSandbox,
  estimateInSandbox,
  readTextInSandbox,
} from "./parser.ts";
import { inServer, neverStarted } from "./sandbox.ts";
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
  /** "zero" (the default) refuses a hosted converter that sends documents under its service's own retention terms; "provider-terms" accepts them. */
  retention?: Retention;
}

/** How long an unused conversion stays, for another process that has yet to record it. */
const KEEP_UNUSED_MS = 10 * 60_000;
/** How long the conversions of a folder that cannot be found stay: its drive may come back. */
const KEEP_MISSING_FOLDER_MS = 30 * 24 * 60 * 60_000;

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
  retention?: Retention;
  key?: string;
  warnings: Problem[];
  error?: Problem;
  /** The sandbox never ran, so the error says nothing about the file and is not written down. */
  retry?: true;
}

interface Ledger {
  root: string;
  files: Record<string, LedgerEntry>;
}

interface ChosenConverter {
  id: string;
  revision: string;
  leavesMachine: boolean;
  retention?: Retention;
}

export interface FilePlan {
  mediaType?: string;
  sha256: string;
  size: number;
  converter?: ChosenConverter;
  producerVersion?: string;
  key?: string;
  /** True when the converter OCRs this file: `liteparse`, which reads English on this machine. */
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

/** The bytes as text, or undefined when they are not UTF-8. */
function utf8(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const problem = (e: unknown): Problem =>
  e instanceof ConvertError || (e instanceof GroveIndexError && e.code === "decode_failed")
    ? { code: e.code, message: e.message }
    : { code: "convert_failed", message: e instanceof Error ? e.message : String(e) };

export const sortedJson = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

const optionsHashOf = (c: Converter | undefined): string =>
  sha256Hex(
    sortedJson(c ? { version: groveConvertPackage.version, options: c.options ?? {} } : {}),
  );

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
  let emptied = false;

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
    const kept = Object.entries(ledger.files).filter(([, entry]) => !entry.retry);
    await writeFile(tmp, `${JSON.stringify({ ...ledger, files: Object.fromEntries(kept) })}\n`);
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
    ...(c.leavesMachine && { retention: c.retention ?? "provider-terms" }),
  });

  async function plan(
    relPath: string,
    abs: string,
    s: FileStat,
    content?: Uint8Array,
  ): Promise<FilePlan> {
    const entries = await files();
    const known = entries[relPath];
    let sha: string;
    let mediaType: string | undefined;
    let error: Problem | undefined;
    if (known && known.size === s.size && known.mtimeMs === s.mtimeMs) {
      sha = known.sha256;
      mediaType = known.mediaType;
      if (mediaType === undefined) error = known.error;
    } else {
      const bytes = content ?? new Uint8Array(await readFile(abs));
      sha = sha256Hex(bytes);
      const detected = await detect(relPath, bytes);
      ({ mediaType, error } = detected);
      const same = known?.sha256 === sha && known.mediaType === mediaType && !known.error;
      entries[relPath] = {
        ...(same && known),
        size: s.size,
        mtimeMs: s.mtimeMs,
        sha256: sha,
        ...(mediaType === undefined ? {} : { mediaType }),
        warnings: same ? known.warnings : [],
        ...(error ? { error } : {}),
        ...(detected.retry && { retry: true }),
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
    if (impl) result.producerVersion = groveConvertPackage.version;
    result.key = cacheKey({
      source: sha,
      converter: converter.id,
      revision: converter.revision,
      options: optionsHashOf(impl),
    });
    if (impl?.id === LITEPARSE) result.ocr = true;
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
  ): Promise<{ mediaType?: string; error?: Problem; retry?: true }> {
    const detectType = inServer() ? detectInSandbox : detectMediaType;
    try {
      return { mediaType: await detectType(bytes, relPath) };
    } catch (e) {
      if (neverStarted(e)) return { error: problem(e), retry: true };
      if (e instanceof ConvertError && e.details.mediaType === "application/octet-stream") {
        // Detection refuses a blank text and one with a control character. The name alone tells
        // whether such a file is a text or a damaged document.
        const text = utf8(bytes);
        if (text !== undefined && !text.includes("\0")) {
          const type = await detectType(new TextEncoder().encode("text"), relPath).catch(() => "");
          if (TEXT_TYPES.has(type)) return { mediaType: type };
        }
      }
      return { error: problem(e) };
    }
  }

  async function currentConversion(plan: FilePlan) {
    if (!plan.key) return;
    const hit = await cache.get(plan.key);
    if (!plan.producerVersion || hit?.document.producer.version === plan.producerVersion)
      return hit;
  }

  async function load(
    relPath: string,
    abs: string,
    s: FileStat,
    bytes: Uint8Array,
  ): Promise<FileLoad> {
    const entries = await files();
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
        ...(detected.retry && { retry: true }),
      };
      dirty = true;
    }
    const entry = entries[relPath] as LedgerEntry;
    if (entry.mediaType !== undefined) entry.error = undefined;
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
      const hit = await currentConversion(p);
      if (hit) {
        document = hit.document;
        assetBytes = hit.assets ?? assetBytes;
      } else {
        if (converter.retention === "provider-terms" && options.retention !== "provider-terms") {
          throw new GroveIndexError(
            "invalid_input",
            `${converter.id} sends documents under the service's own retention terms; give retention: "provider-terms"`,
            {
              details: { option: "retention", converter: converter.id },
              hint: 'retention: "provider-terms"',
            },
          );
        }
        if (converter === TEXT_READER) {
          document = inServer()
            ? await readTextInSandbox(relPath, bytes, mediaType)
            : readText(relPath, bytes, mediaType);
        } else {
          const done = inServer()
            ? await convertInSandbox(bytes, relPath, await choose(mediaType))
            : await groveConvert(bytes, {
                name: relPath,
                assets: true,
                converter: converter.id,
                converters: extra,
              });
          document = done.document;
          assetBytes = done.assets;
        }
        await cache.set(key, { document, assets: assetBytes });
        options.onConvert?.(relPath, converter.id);
      }
    } catch (e) {
      // Its type was read, so its listed version already stands for a finished conversion.
      if (neverStarted(e)) throw e;
      // The retention refusal stops the run; any other failure is this file's own.
      if (e instanceof GroveIndexError && e.details.option === "retention") throw e;
      const error = problem(e);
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
    if (converter.retention) entry.retention = converter.retention;
    else delete entry.retention;
    entry.key = key;
    entry.warnings = (document.warnings ?? []).map((w) => ({ code: w.code, message: w.message }));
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
      if (entries[item.relPath]?.key === p.key && (await currentConversion(p))) continue;
      let pages = 1;
      let price: Price | undefined;
      if (p.converter !== TEXT_READER && p.mediaType) {
        const bytes = new Uint8Array(await readFile(item.abs));
        try {
          const est = inServer()
            ? await estimateInSandbox(bytes, item.relPath, await choose(p.mediaType))
            : await estimate(bytes, {
                name: item.relPath,
                converter: p.converter.id,
                converters: extra,
              });
          pages = est.pages;
          price =
            est.price === undefined || est.price === "unknown" ? "unknown" : { usd: est.price.usd };
        } catch (error) {
          if (error instanceof GroveIndexError && error.code === "decode_failed") throw error;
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
      if (!present || revision === undefined || !e.converter || !e.revision) continue;
      const kept = `${e.converter}@${e.revision}`;
      const current = `${e.converter}@${revision}`;
      stale.push({
        id: relPath,
        converter: e.converter,
        revision: e.revision,
        current,
        reason: "converter_revised",
        message: `Converted by ${kept}; the next index re-converts it with ${current}.`,
      });
    }
    const terms = new Map<string, Retention>();
    for (const e of Object.values(entries)) {
      if (!e.converter || !e.retention) continue;
      if (terms.get(e.converter) !== "provider-terms") terms.set(e.converter, e.retention);
    }
    const retention = [...terms].map(([converter, r]) => ({ converter, retention: r }));
    return { converters, missing, warnings, stale, ...(retention.length > 0 && { retention }) };
  }

  async function prune(presentPaths: Set<string>): Promise<void> {
    const entries = await files();
    // An empty folder may be a drive that is not mounted, and a hosted conversion costs money.
    emptied = presentPaths.size === 0;
    for (const relPath of emptied ? [] : Object.keys(entries)) {
      if (presentPaths.has(relPath)) continue;
      delete entries[relPath];
      dirty = true;
    }
    chosen = new Map();
    await persist();
  }

  /** Deletes the conversions that no folder's file uses. With `now`, the newest ones too. */
  async function forget(now: boolean): Promise<void> {
    if (stateDir === undefined) return;
    if (emptied && now) {
      ledger = { root: absRoot, files: record() };
      dirty = true;
    }
    await persist();
    const used = new Set<string>();
    const ledgers = join(stateDir, "conversions", "folders");
    for (const name of await readdir(ledgers).catch(() => [])) {
      if (!name.endsWith(".json")) continue;
      const file = join(ledgers, name);
      let recorded: Ledger;
      try {
        recorded = JSON.parse(await readFile(file, "utf8")) as Ledger;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
        return; // What an unreadable ledger uses is unknown.
      }
      const missing = await stat(recorded.root).then(
        () => false,
        (e) => e.code === "ENOENT",
      );
      // Written when the folder is first found missing, so its time says since when.
      const marker = `${file}.missing`;
      if (!missing) await rm(marker, { force: true });
      else {
        const since = await stat(marker).then(
          (s) => s.mtimeMs,
          () => undefined,
        );
        if (since === undefined) await writeFile(marker, "");
        else if (since < Date.now() - KEEP_MISSING_FOLDER_MS) {
          await rm(file, { force: true });
          await rm(marker, { force: true });
          continue;
        }
      }
      for (const { key } of Object.values(recorded.files)) if (key) used.add(key);
    }
    const documents = join(stateDir, "conversions", "documents");
    for (const name of await readdir(documents).catch(() => [])) {
      if (used.has(name.split(".")[0]!)) continue;
      const file = join(documents, name);
      const written = await stat(file).then(
        (s) => s.mtimeMs,
        () => undefined,
      );
      if (written !== undefined && (now || written < Date.now() - KEEP_UNUSED_MS))
        await rm(file, { force: true });
    }
  }

  return { plan, load, forecast, status, prune, persist, forget };
}
