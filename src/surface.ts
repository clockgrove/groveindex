/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import {
  type Example,
  type Index,
  type IndexStatus,
  type PutDocument,
  type SyncResult,
  syncSource,
  toBase64,
} from "./contract.ts";
import { AUDIO_EXTENSIONS, decodeAudio, encodeWav, isWav, resolveFfmpeg } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import type { Embedder } from "./embedder.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
import { publicProviders } from "./public/providers.ts";
import { type SavedPublic, savePublic } from "./public/save.ts";
import type { PublicHit } from "./public/provider.ts";
import { type PublicQuery, type PublicResult, searchPublic } from "./public/search.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "./scripted.ts";
import { parse as parseYaml } from "yaml";
import { CLAP_MANIFEST, MODEL_MANIFEST, WHISPER_MANIFEST } from "./model-manifest.ts";
import { loadClap } from "./clap.ts";
import { loadWhisper } from "./whisper.ts";
import type { Transcriber } from "./transcriber.ts";
import { exists, modelFolder, setupModel, setupModels } from "./setup.ts";
import type { Anchor } from "./source.ts";
import { loadSiglip2 } from "./siglip2.ts";
import type { Capture } from "./web/capture.ts";
import { playwrightCapture } from "./web/playwright.ts";
import { ScriptedCapture } from "./web/scripted-capture.ts";
import { type BrowserChoice, defaultStateDir, readBrowserChoice, setupWeb } from "./web/setup.ts";
import { WEB_FIELDS, webSource } from "./web/source.ts";

export interface SurfaceOptions {
  folder: string;
  /** The local index's folder; `<folder>/.gidx` when absent. */
  index?: string;
  /** The collection's name; "default" when absent, whatever the paths. */
  collection?: string;
  /** A remote GroveIndex's URL; the index is local when absent. */
  remote?: string;
  /** The environment variable holding the remote's API key. */
  keyEnv?: string;
  models?: string;
  /** A named local embedder, or a ready one such as a hosted embedder. */
  embedder?: "siglip2" | "scripted" | Embedder;
  /** The FFmpeg binary for audio other than WAV. */
  ffmpeg?: string;
  /** GroveIndex's state directory: web captures and the browser choice; `defaultStateDir()` when absent. */
  state?: string;
}

/** The fields the surface's index declares: those of a folder's documents and of a web page's. */
export const SURFACE_FIELDS = { ...FOLDER_FIELDS, ...WEB_FIELDS };

export function defaultModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GIDX_MODELS) return env.GIDX_MODELS;
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "groveindex", "models");
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    return join(env.LOCALAPPDATA, "groveindex", "models");
  }
  return join(homedir(), ".cache", "groveindex", "models");
}

export async function loadEmbedder(
  o: Pick<SurfaceOptions, "embedder" | "models">,
): Promise<Embedder> {
  if (typeof o.embedder === "object") return o.embedder;
  return o.embedder === "scripted"
    ? new ScriptedEmbedder()
    : await loadSiglip2(o.models ?? defaultModelsDir());
}

/** The audio–text space public audio is ranked in; without it an audio search cannot run. */
async function loadAudioSpace(g: SurfaceOptions): Promise<Embedder> {
  if (g.embedder === "scripted") return new ScriptedAudioEmbedder();
  const space = (await installedAudioModels(g.models ?? defaultModelsDir())).spaces?.[0];
  if (space === undefined) {
    throw new GroveIndexError("model_missing", "The audio model is not installed.", {
      hint: "Run gidx setup audio",
    });
  }
  return space;
}

export interface PublicSurface {
  search: (query: PublicQuery) => Promise<PublicResult>;
  /** Copies a hit into the folder, then indexes the folder. */
  save: (hit: PublicHit) => Promise<{ saved: SavedPublic; indexed: SyncResult }>;
}

/** Searching and saving public images, sounds and videos over one set of providers; the embedder loads on the first query and is kept. */
export function publicSurface(
  g: SurfaceOptions,
  /** The index to sync after a save, left open; a new one is opened and closed when absent. */
  shared?: () => Promise<Index>,
): PublicSurface {
  let embedder: Promise<Embedder> | undefined;
  let audio: Promise<Embedder> | undefined;
  const providers = publicProviders();
  return {
    search: async (query) => {
      // a dry run makes no request and embeds nothing: it needs no model
      if (query.dryRun === true) return searchPublic(query, { providers });
      // audio is ranked in the audio space alone: the image model is not loaded for it
      if (query.media === "audio") {
        return searchPublic(query, {
          audioEmbedder: await (audio ??= loadAudioSpace(g)),
          ...(g.ffmpeg !== undefined && { ffmpeg: g.ffmpeg }),
          providers,
        });
      }
      embedder ??= loadEmbedder(g);
      // image and video rank stills and text: no audio is decoded, so no FFmpeg is passed
      return searchPublic(query, {
        embedder: await embedder,
        providers,
      });
    },
    save: async (hit) => {
      const saved = await savePublic(hit, { folder: g.folder, providers });
      if (shared !== undefined)
        return { saved, indexed: await indexFolder(await shared(), g.folder) };
      const index = await openSurfaceIndex(g);
      try {
        return { saved, indexed: await indexFolder(index, g.folder) };
      } finally {
        await closeIndex(index);
      }
    },
  };
}

export async function openSurfaceIndex(
  o: SurfaceOptions,
  { readOnly }: { readOnly?: boolean } = {},
): Promise<Index> {
  const collection = o.collection ?? "default";
  if (o.remote !== undefined) {
    return openIndex({
      backend: "remote",
      url: o.remote,
      ...(o.keyEnv !== undefined && { keyVariable: o.keyEnv }),
      collection,
    });
  }
  const embedder = await loadEmbedder(o);
  const audio =
    o.embedder === "scripted" ? {} : await installedAudioModels(o.models ?? defaultModelsDir());
  return openIndex({
    backend: "local",
    dir: o.index ?? join(o.folder, ".gidx"),
    collection,
    embedder,
    ...(o.embedder === "scripted" && {
      spaces: [new ScriptedAudioEmbedder()],
      transcriber: new ScriptedTranscriber(),
    }),
    ...audio,
    fields: SURFACE_FIELDS,
    ...(readOnly === true && { readOnly }),
  });
}

/** The CLAP space and the Whisper transcriber, each only when all of its files are in the models folder. */
export async function installedAudioModels(
  modelsDir: string,
  loaders: {
    clap?: typeof loadClap;
    whisper?: typeof loadWhisper;
  } = {},
): Promise<{ spaces?: Embedder[]; transcriber?: Transcriber }> {
  const present = async (m: typeof CLAP_MANIFEST): Promise<boolean> => {
    for (const f of m.files) {
      if (!(await exists(join(modelFolder(modelsDir, m), f.path)))) return false;
    }
    return true;
  };
  const clap = (await present(CLAP_MANIFEST))
    ? await (loaders.clap ?? loadClap)(modelsDir)
    : undefined;
  const whisper = (await present(WHISPER_MANIFEST))
    ? await (loaders.whisper ?? loadWhisper)(modelsDir)
    : undefined;
  return {
    ...(clap !== undefined && { spaces: [clap] }),
    ...(whisper !== undefined && { transcriber: whisper }),
  };
}

/** The image model (no target or `image`) or the audio models (`audio`). */
export function setup(
  o: Pick<SurfaceOptions, "models">,
  onProgress?: (message: string) => void,
  target?: "image",
): Promise<{ dir: string }>;
export function setup(
  o: Pick<SurfaceOptions, "models" | "state">,
  onProgress: ((message: string) => void) | undefined,
  target: "web",
  web?: BrowserChoice,
): Promise<Awaited<ReturnType<typeof setupWeb>>>;
export function setup(
  o: Pick<SurfaceOptions, "models">,
  onProgress?: (message: string) => void,
  target?: string,
  web?: BrowserChoice,
): Promise<{ dir: string } | { dirs: string[] } | Awaited<ReturnType<typeof setupWeb>>>;
export async function setup(
  o: Pick<SurfaceOptions, "models" | "state">,
  onProgress?: (message: string) => void,
  target?: string,
  web: BrowserChoice = {},
): Promise<{ dir: string } | { dirs: string[] } | Awaited<ReturnType<typeof setupWeb>>> {
  const modelsDir = o.models ?? defaultModelsDir();
  const progress = onProgress !== undefined && { onProgress };
  if (target === undefined || target === "image") {
    return setupModel({ modelsDir, manifest: MODEL_MANIFEST, ...progress });
  }
  if (target === "audio") {
    return setupModels({ modelsDir, manifests: [CLAP_MANIFEST, WHISPER_MANIFEST], ...progress });
  }
  if (target === "web") {
    return setupWeb({ stateDir: o.state ?? defaultStateDir(), ...web, ...progress });
  }
  throw new GroveIndexError("invalid_input", `Unknown setup target "${target}".`, {
    hint: "Use image, audio or web.",
  });
}

export function indexFolder(
  index: Index,
  folder: string,
  { ffmpeg, ...o }: { rebuild?: boolean; ffmpeg?: string } = {},
): Promise<SyncResult> {
  return syncSource(index, folderSource(folder, ffmpeg === undefined ? {} : { ffmpeg }), o);
}

export interface WebIndexOptions {
  urls?: string[];
  /** A file of page URLs, one per line. */
  urlFile?: string;
  sitemap?: string;
  /** Capture every page again. */
  rebuild?: boolean;
  /** Index pages robots.txt disallows. */
  ignoreRobots?: boolean;
  state?: string;
  /** Renders changed pages; the recorded browser choice when absent. */
  capture?: () => Capture | Promise<Capture>;
}

/** Indexes the pages a URL list, a URL file or a sitemap names, here, into any index; no link is followed. */
export async function indexWeb(
  index: Index,
  o: WebIndexOptions,
): Promise<SyncResult & { skipped: { url: string; reason: string }[] }> {
  const stateDir = o.state ?? defaultStateDir();
  const skipped: { url: string; reason: string }[] = [];
  const source = webSource({
    ...(o.urls !== undefined && { urls: o.urls }),
    ...(o.urlFile !== undefined && { urlFile: o.urlFile }),
    ...(o.sitemap !== undefined && { sitemap: o.sitemap }),
    stateDir,
    robots: o.ignoreRobots !== true,
    force: o.rebuild === true,
    onSkip: (url, reason) => skipped.push({ url, reason }),
    capture: o.capture ?? (async () => playwrightCapture(await readBrowserChoice(stateDir))),
  });
  const result = await syncSource(index, source, o.rebuild === true ? { rebuild: true } : {});
  return { ...result, skipped };
}

/** Offline runs capture with the scripted capture and need no browser; otherwise the recorded browser choice. */
export function surfaceCapture(
  g: Pick<SurfaceOptions, "embedder" | "state">,
): (() => Capture) | undefined {
  return g.embedder === "scripted" ? () => new ScriptedCapture() : undefined;
}

/**
 * The index's status, with the audio decoders of the folder source `indexFolder` decodes with:
 * here, on this machine, also when the index is remote.
 */
export async function folderStatus(
  index: Index,
  folder: string,
  { ffmpeg }: { ffmpeg?: string } = {},
): Promise<IndexStatus> {
  const { decoders: _theirs, ...status } = await index.status();
  if (!(await index.describe()).media.includes("audio")) return status;
  const decoders = folderSource(folder, ffmpeg === undefined ? {} : { ffmpeg }).decoders?.();
  return { ...status, ...(decoders !== undefined && { decoders }) };
}

/**
 * Reads an example file; a file that cannot be read is `invalid_input` naming the path. An audio
 * file is decoded as the folder source decodes it (FFmpeg for all but WAV) and sent as a 48 kHz
 * mono 16-bit WAV, the form every indexed window has.
 */
export async function exampleFromFile(
  path: string,
  { ffmpeg }: { ffmpeg?: string } = {},
): Promise<Example> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (e) {
    throw new GroveIndexError("invalid_input", `Cannot read the example file "${path}".`, {
      hint: "Give the path of a readable image or audio file.",
      details: { file: path, reason: (e as NodeJS.ErrnoException).code ?? String(e) },
      cause: e,
    });
  }
  if (!AUDIO_EXTENSIONS.has(extname(path).slice(1).toLowerCase())) {
    return { image: bytes.toString("base64") };
  }
  const data = new Uint8Array(bytes);
  const found = isWav(data) ? null : resolveFfmpeg(ffmpeg === undefined ? {} : { ffmpeg });
  return { audio: toBase64(encodeWav(await decodeAudio(data, { ffmpeg: found }))) };
}

export async function closeIndex(index: Index): Promise<void> {
  const closable = index as { close?: () => unknown };
  if (typeof closable.close === "function") await closable.close();
}

const FRONTMATTER = /^\s*---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

const badInput = (message: string, hint?: string): GroveIndexError =>
  new GroveIndexError("invalid_input", message, hint === undefined ? {} : { hint });

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The documents a body of markdown with frontmatter, a JSON document, a JSON array or JSONL holds. */
export function parsePutBody(raw: string, id?: string): PutDocument[] {
  const text = raw.replace(/^\uFEFF/, "");
  const trimmed = text.trim();
  if (trimmed.startsWith("---")) {
    const m = FRONTMATTER.exec(text.replace(/^\s+/, ""));
    if (m === null) throw badInput("The frontmatter is not closed with a line of ---.");
    let meta: unknown;
    try {
      meta = parseYaml(m[1] ?? "") ?? {};
    } catch (e) {
      throw badInput(`The frontmatter is not valid YAML: ${(e as Error).message}`);
    }
    if (!isObject(meta)) throw badInput("The frontmatter must be a mapping of document fields.");
    for (const key of ["markdown", "bytes", "file"]) {
      if (key in meta)
        throw badInput(`The frontmatter cannot set ${key}; the body is the markdown.`);
    }
    const doc = { ...meta, ...(id !== undefined && { id }), markdown: m[2] ?? "" };
    if (typeof doc.id !== "string" || doc.id === "") {
      throw badInput("give --id or an id in the frontmatter");
    }
    return [doc as unknown as PutDocument];
  }
  // --id says the body is one markdown document, whatever its first character.
  if (id !== undefined) return [{ id, markdown: text }];
  const json = (source: string, where: string): unknown => {
    try {
      return JSON.parse(source);
    } catch (e) {
      throw badInput(`${where} is not valid JSON: ${(e as Error).message}`);
    }
  };
  const checked = (v: unknown, where: string): PutDocument => {
    if (!isObject(v)) throw badInput(`${where} is not a JSON object.`);
    return v as unknown as PutDocument;
  };
  if (trimmed.startsWith("[")) {
    const list = json(trimmed, "The body");
    if (!Array.isArray(list)) throw badInput("The body is not a JSON array.");
    return list.map((v, i) => checked(v, `Document ${i + 1}`));
  }
  try {
    const one = JSON.parse(trimmed);
    if (isObject(one)) return [one as unknown as PutDocument];
  } catch {
    // not one JSON document: JSONL, or plain markdown
  }
  if (trimmed.startsWith("{")) {
    const lines = text.split(/\r?\n/);
    const docs: PutDocument[] = [];
    lines.forEach((line, i) => {
      if (line.trim() === "") return;
      docs.push(checked(json(line, `Line ${i + 1}`), `Line ${i + 1}`));
    });
    return docs;
  }
  throw badInput("give --id or an id in the frontmatter");
}

export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function clock(seconds: number): string {
  const tenths = Math.floor(seconds * 10 + 1e-6);
  const h = Math.floor(tenths / 36000);
  const m = Math.floor((tenths % 36000) / 600);
  const sec = ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** Where in its document a hit lies, as a person reads it: a time span, a page, a slide, a sheet range, a section or a fragment. */
export function momentOf(anchor?: Anchor): string | undefined {
  if (anchor === undefined) return undefined;
  if ("startS" in anchor) return `${clock(anchor.startS)}–${clock(anchor.endS)}`;
  if ("page" in anchor) return `page ${anchor.page}`;
  if ("slide" in anchor) return `slide ${anchor.slide}`;
  if ("sheet" in anchor) return `${anchor.sheet}!${anchor.range}`;
  if ("section" in anchor) return anchor.section.join(" > ");
  return `#${anchor.fragment}`;
}
