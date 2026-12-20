/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import type { Converter } from "@clockgrove/groveconvert";
import {
  type Example,
  type Index,
  type IndexStatus,
  type PendingResult,
  type PutDocument,
  pendingSource,
  type SyncResult,
  syncSource,
  toBase64,
} from "./contract.ts";
import { AUDIO_EXTENSIONS, decodeAudio, encodeWav, isWav, resolveFfmpeg } from "./audio.ts";
import { VIDEO_EXTENSIONS } from "./video.ts";
import { GroveIndexError } from "./errors.ts";
import type { Embedder } from "./embedder.ts";
import { FEED_FIELDS, feedSource } from "./feed.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
import { publicProviders } from "./public/providers.ts";
import { type SavedPublic, savePublic } from "./public/save.ts";
import type { PublicHit } from "./public/provider.ts";
import { type PublicQuery, type PublicResult, searchPublic } from "./public/search.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "./scripted.ts";
import { parse as parseYaml } from "yaml";
import { CLAP_MANIFEST, MODEL_MANIFEST, type ModelManifest } from "./model-manifest.ts";
import { loadClap } from "./clap.ts";
import {
  DEFAULT_SPEECH_MODEL,
  chooseSpeech,
  chosenSpeech,
  loadSpeech,
  speechManifest,
} from "./speech.ts";
import type { Transcriber } from "./transcriber.ts";
import { exists, modelFolder, setupModel, setupModels } from "./setup.ts";
import type { Anchor } from "./source.ts";
import { loadSiglip2 } from "./siglip2.ts";
import type { Capture } from "./web/capture.ts";
import { playwrightCapture } from "./web/playwright.ts";
import { ScriptedCapture } from "./web/scripted-capture.ts";
import { type BrowserChoice, readBrowserChoice, setupWeb } from "./web/setup.ts";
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
  /** GroveIndex's state directory: the feed cache, web captures and the browser choice; see `defaultStateDir`. */
  state?: string;
  /** A named local embedder, or a ready one such as a hosted embedder. */
  embedder?: "siglip2" | "scripted" | Embedder;
  /** Further hosted spaces, after the audio ones. */
  spaces?: Embedder[];
  /** The FFmpeg binary for audio other than WAV. */
  ffmpeg?: string;
  /** The scene-change threshold for video frames (0 to 1). */
  sceneThreshold?: number;
  /** The longest gap, in seconds, between video frames. */
  frameEveryS?: number;
  /** The collection's speech language; detected per document when absent. */
  language?: string;
  /** The collection's settings: ids of the converters that convert its documents, in addition to those a call names. */
  convertWith?: string[];
}

function userCacheDir(env: NodeJS.ProcessEnv): string {
  if (env.XDG_CACHE_HOME) return join(env.XDG_CACHE_HOME, "groveindex");
  if (process.platform === "win32" && env.LOCALAPPDATA) return join(env.LOCALAPPDATA, "groveindex");
  return join(homedir(), ".cache", "groveindex");
}

/** GroveIndex's state directory: GIDX_STATE, else the user cache folder's `groveindex`. */
export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.GIDX_STATE ? env.GIDX_STATE : userCacheDir(env);
}

type FolderOptions = Pick<SurfaceOptions, "ffmpeg" | "sceneThreshold" | "frameEveryS" | "state"> & {
  /** Converters besides the built-in ones, such as a hosted one; each runs only when named by `convertWith`. */
  converters?: Converter[];
  /** The ids of the converters this call names. */
  convertWith?: string[];
};

const folderSourceFor = (folder: string, o: FolderOptions) =>
  folderSource(folder, {
    stateDir: o.state ?? defaultStateDir(),
    ...(o.converters !== undefined && { converters: o.converters }),
    ...(o.convertWith !== undefined && { convertWith: o.convertWith }),
    ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
    ...(o.sceneThreshold !== undefined && { sceneThreshold: o.sceneThreshold }),
    ...(o.frameEveryS !== undefined && { frameEveryS: o.frameEveryS }),
  });

/** The fields the surface's index declares: those of a folder's documents, a feed's episodes and a web page's. */
export const SURFACE_FIELDS = { ...FOLDER_FIELDS, ...FEED_FIELDS, ...WEB_FIELDS };

export function defaultModelsDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.GIDX_MODELS) return env.GIDX_MODELS;
  return join(defaultStateDir(env), "models");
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
  const spaces = [
    ...(o.embedder === "scripted" ? [new ScriptedAudioEmbedder()] : (audio.spaces ?? [])),
    ...(o.spaces ?? []),
  ];
  const { spaces: _audioSpaces, ...audioRest } = audio;
  return openIndex({
    backend: "local",
    dir: o.index ?? join(o.folder, ".gidx"),
    collection,
    embedder,
    ...(o.embedder === "scripted" && { transcriber: new ScriptedTranscriber() }),
    ...audioRest,
    ...(spaces.length > 0 && { spaces }),
    ...(o.language !== undefined && { language: o.language }),
    ...(o.convertWith !== undefined && o.convertWith.length > 0 && { convertWith: o.convertWith }),
    fields: SURFACE_FIELDS,
    ...(readOnly === true && { readOnly }),
  });
}

/** The CLAP space and the chosen speech model, each only when all of its files are in the models folder. */
export async function installedAudioModels(
  modelsDir: string,
  loaders: {
    clap?: typeof loadClap;
    speech?: typeof loadSpeech;
  } = {},
): Promise<{ spaces?: Embedder[]; transcriber?: Transcriber }> {
  const present = async (m: ModelManifest): Promise<boolean> => {
    for (const f of m.files) {
      if (!(await exists(join(modelFolder(modelsDir, m), f.path)))) return false;
    }
    return true;
  };
  const clap = (await present(CLAP_MANIFEST))
    ? await (loaders.clap ?? loadClap)(modelsDir)
    : undefined;
  const chosen = await chosenSpeech(modelsDir);
  const speech = (await present(speechManifest(chosen)))
    ? await (loaders.speech ?? loadSpeech)(chosen, modelsDir)
    : undefined;
  return {
    ...(clap !== undefined && { spaces: [clap] }),
    ...(speech !== undefined && { transcriber: speech }),
  };
}

/** The image model (no target or `image`), the audio models (`audio`) or the browser web pages are captured with (`web`). */
export function setup(
  o: Pick<SurfaceOptions, "models">,
  onProgress?: (message: string) => void,
  target?: "image",
  choices?: { speech?: string },
): Promise<{ dir: string }>;
export function setup(
  o: Pick<SurfaceOptions, "models" | "state">,
  onProgress: ((message: string) => void) | undefined,
  target: "web",
  web?: BrowserChoice,
): Promise<Awaited<ReturnType<typeof setupWeb>>>;
export function setup(
  o: Pick<SurfaceOptions, "models" | "state">,
  onProgress?: (message: string) => void,
  target?: string,
  choices?: { speech?: string } & BrowserChoice,
): Promise<{ dir: string } | { dirs: string[] } | Awaited<ReturnType<typeof setupWeb>>>;
export async function setup(
  o: Pick<SurfaceOptions, "models" | "state">,
  onProgress?: (message: string) => void,
  target?: string,
  { speech, ...web }: { speech?: string } & BrowserChoice = {},
): Promise<{ dir: string } | { dirs: string[] } | Awaited<ReturnType<typeof setupWeb>>> {
  const modelsDir = o.models ?? defaultModelsDir();
  const progress = onProgress !== undefined && { onProgress };
  if (speech !== undefined && target !== "audio") {
    throw new GroveIndexError("invalid_input", "A speech model is chosen for the audio target.", {
      hint: "Run setup audio --speech <model>.",
    });
  }
  if (target === undefined || target === "image") {
    return setupModel({ modelsDir, manifest: MODEL_MANIFEST, ...progress });
  }
  if (target === "audio") {
    const id = speech ?? DEFAULT_SPEECH_MODEL;
    const manifest = speechManifest(id);
    const done = await setupModels({
      modelsDir,
      manifests: [CLAP_MANIFEST, manifest],
      ...progress,
    });
    await chooseSpeech(modelsDir, id);
    return done;
  }
  if (target === "web") {
    return setupWeb({ stateDir: o.state ?? defaultStateDir(), ...web, ...progress });
  }
  throw new GroveIndexError("invalid_input", `Unknown setup target "${target}".`, {
    hint: "Use image, audio or web.",
  });
}

/** The converters a call names and those the collection's settings name, each once. */
async function namedConverters(index: Index, o: FolderOptions): Promise<FolderOptions> {
  const convertWith = [
    ...new Set([...(o.convertWith ?? []), ...((await index.describe()).convertWith ?? [])]),
  ];
  return { ...o, convertWith };
}

/** Indexes the folder; documents convert with the converters the call and the collection's settings name. */
export async function indexFolder(
  index: Index,
  folder: string,
  { rebuild, ...o }: { rebuild?: boolean } & FolderOptions = {},
): Promise<SyncResult> {
  const source = folderSourceFor(folder, await namedConverters(index, o));
  return syncSource(index, source, rebuild === undefined ? {} : { rebuild });
}

/**
 * The work `indexFolder` would do, conversions included (files, pages, and hosted conversions with
 * their price or "unknown"); it converts and embeds nothing.
 */
export async function pendingFolder(
  index: Index,
  folder: string,
  { rebuild, ...o }: { rebuild?: boolean } & FolderOptions = {},
): Promise<PendingResult> {
  const source = folderSourceFor(folder, await namedConverters(index, o));
  return pendingSource(index, source, rebuild === undefined ? {} : { rebuild });
}

export function indexFeeds(
  index: Index,
  {
    feeds,
    opml,
    state,
    ffmpeg,
    publicOnly,
    rebuild,
    sceneThreshold,
    frameEveryS,
  }: {
    sceneThreshold?: number;
    frameEveryS?: number;
    feeds?: string[];
    opml?: string;
    state?: string;
    ffmpeg?: string;
    publicOnly?: boolean;
    rebuild?: boolean;
  },
): Promise<SyncResult> {
  const source = feedSource({
    ...(feeds !== undefined && { feeds }),
    ...(opml !== undefined && { opml }),
    cacheDir: join(state ?? defaultStateDir(), "feeds"),
    ...(publicOnly !== undefined && { publicOnly }),
    ...(ffmpeg !== undefined && { ffmpeg }),
    ...(sceneThreshold !== undefined && { sceneThreshold }),
    ...(frameEveryS !== undefined && { frameEveryS }),
  });
  return syncSource(index, source, rebuild === true ? { rebuild } : {});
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
  { checkDrift, ...o }: FolderOptions & { checkDrift?: boolean } = {},
): Promise<IndexStatus> {
  const {
    decoders: _theirs,
    conversion: _own,
    ...status
  } = await index.status(checkDrift === true ? { checkDrift } : {});
  const source = folderSourceFor(folder, await namedConverters(index, o));
  const decoders = source.decoders?.();
  const conversion = await source.conversionStatus?.();
  return {
    ...status,
    ...(decoders !== undefined && { decoders }),
    ...(conversion !== undefined && { conversion }),
  };
}

/**
 * Reads an example file; a file that cannot be read is `invalid_input` naming the path. An audio
 * file, or a video file's audio track, is decoded as the folder source decodes it (FFmpeg for all
 * but WAV) and sent as a 48 kHz mono 16-bit WAV, the form every indexed window has.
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
  const ext = extname(path).slice(1).toLowerCase();
  if (!AUDIO_EXTENSIONS.has(ext) && !VIDEO_EXTENSIONS.has(ext)) {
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
