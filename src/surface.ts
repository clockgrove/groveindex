import { setupAutoReranker } from "./auto-reranker.ts";
/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { mediaLayout, missingMedia, textImage } from "./text-image.ts";
import { checkDeadline, readOptions, type ReadOptions, withDeadline } from "./deadline.ts";
import { readFile } from "node:fs/promises";
import { openReal, readInside } from "./inside.ts";
import { extname, join } from "node:path";
import type { Converter } from "@clockgrove/groveconvert";
import type { Retention } from "./hosted/route.ts";
import type { BaselineReadiness } from "./contract/baseline.ts";
import type { PutDocument } from "./contract/documents.ts";
import type { Example } from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IndexStatus } from "./contract/status.ts";
import type { PendingResult, SyncWritten } from "./contract/sync.ts";
import { toBase64 } from "./portable.ts";
import { type SourceSyncResult, pendingSource, syncSource } from "./sync-source.ts";
import type { Transcriber } from "./transcriber.ts";
import { mediaOf, soundOf } from "./media.ts";
import { GroveIndexError } from "./errors.ts";
import { DEFAULT_KEY_VARIABLE } from "./wire.ts";
import { type Embedder, hostedOf, indexedInputs, inputsOf, textFirst } from "./embedder.ts";
import { FEED_FIELDS, feedSource } from "./feed.ts";
import { FOLDER_FIELDS, folderMatches, createFolderSource, needsFolderModel } from "./folder.ts";
import { localTextEmbedder, type LocalTextOptions } from "./local-endpoint.ts";
import type { StoreSpec } from "./open-store.ts";
import { checkFields, type Fields } from "./store.ts";
import { LocalIndex } from "./local.ts";
import { openIndex } from "./open-index.ts";
import { defaultModelsDir, defaultStateDir } from "./paths.ts";
import { publicProviders } from "./public/providers.ts";
import { type SavedPublic, savePublic } from "./public/save.ts";
import type { PublicHit } from "./public/provider.ts";
import { type PublicQuery, type PublicResult, searchPublic } from "./public/search.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "./scripted.ts";
import { parse as parseYaml } from "yaml";
import { embedQueriesHere } from "./hosted/embedder.ts";
import {
  BGE_MANIFEST,
  CLAP_MANIFEST,
  GTE_RERANKER_MANIFEST,
  MODEL_MANIFEST,
  type ModelManifest,
} from "./model-manifest.ts";
import { cudaInstalled, knownCudaMedia, probeCuda } from "./cuda.ts";
import { currentDevice, type Device, readProviders, withDevice } from "./device.ts";
import { loadClap } from "./clap.ts";
import {
  chooseSpeech,
  chosenSpeech,
  describeSpeechModels,
  loadSpeech,
  speechModel,
  speechManifests,
} from "./speech.ts";
import { exists, modelFolder } from "./setup.ts";
import type { Anchor } from "./source.ts";
import { lazyEmbedder, lazyQueries, lazySpeech } from "./lazy-model.ts";
import { loadReranker, loadTextModel, queryTextModel } from "./text-model.ts";
import type { Reranker } from "./rerank.ts";
import { assertModelFiles, loadSiglip2 } from "./siglip2.ts";
import type { Capture } from "./web/capture.ts";
import { playwrightCapture } from "./web/playwright.ts";
import { ScriptedCapture } from "./web/scripted-capture.ts";
import { type BrowserChoice, readBrowserChoice, recordBrowserChoice } from "./web/setup.ts";
import {
  type SetupBaselineOptions,
  baselineReadiness,
  runtimeSpeech,
  browserExecutable,
  missingPiece,
  setupBaseline,
} from "./baseline.ts";
import { WEB_FIELDS, webSource } from "./web/source.ts";
import { recordedServices } from "./web/service.ts";
import { checkOwn } from "./own.ts";
import type { PageCapture } from "@clockgrove/groveconvert/capture";

export interface SurfaceOptions {
  folder: string;
  /** False: a search's words go to a hosted embedder only when the request asks. */
  embedWords?: boolean;
  /** Remove known secret formats from incoming text and query words. */
  removeSecrets?: boolean;
  /** The local index's folder; `<folder>/.gidx` when absent. */
  index?: string;
  /** The collection's name; "default" when absent, whatever the paths. */
  collection?: string;
  /** A GroveIndex server's URL; the index is local when absent. */
  server?: string;
  /** The environment variable holding the server's API key. */
  serverKeyEnv?: string;
  models?: string;
  /** GroveIndex's state directory: the feed cache, web captures and the browser choice; see `defaultStateDir`. */
  state?: string;
  /** A named local embedder, or a ready one such as a hosted embedder. */
  embedder?: "siglip2" | "scripted" | Embedder;
  /** Use this embedding server in place of the bundled text encoder. */
  textEndpoint?: LocalTextOptions;
  /** Further spaces, after the audio ones. */
  spaces?: Embedder[];
  /** The FFmpeg binary for audio other than WAV. */
  ffmpeg?: string;
  /** The scene-change threshold for video frames (0 to 1). */
  sceneThreshold?: number;
  /** The longest gap, in seconds, between video frames. */
  frameEveryS?: number;
  /** The speech model, by id; the recorded choice when absent. */
  speech?: string;
  /** The collection's speech language; detected per document when absent. */
  language?: string;
  /** "bundled" reranks with the local model, and is refused with a server, or a hosted embedder or space; "none" when absent. */
  reranker?: "bundled" | "none" | "gte-reranker-modernbert-base";
  /** What reranks in place of the bundled model. */
  rerankWith?: Reranker;
  /** The collection's settings: ids of the converters that convert its documents, in addition to those a call names. */
  convertWith?: string[];
}

export { defaultModelsDir, defaultStateDir };

export type FolderOptions = Pick<
  SurfaceOptions,
  "ffmpeg" | "sceneThreshold" | "frameEveryS" | "state" | "models" | "speech"
> & {
  /** Converters besides the built-in ones, such as a hosted one; each runs only when named by `convertWith`. */
  converters?: Converter[];
  /** The ids of the converters this call names. */
  convertWith?: string[];
  /** "provider-terms" lets a hosted converter send documents under its service's own retention terms; "zero" (the default) refuses one. */
  retention?: Retention;
};

/** Settings shared by folder operations. The call selects any additional converters by id. */
export const folderOptions = (g: FolderOptions): FolderOptions => ({
  ...(g.state !== undefined && { state: g.state }),
  ...(g.models !== undefined && { models: g.models }),
  ...(g.speech !== undefined && { speech: g.speech }),
  ...(g.ffmpeg !== undefined && { ffmpeg: g.ffmpeg }),
  ...(g.sceneThreshold !== undefined && { sceneThreshold: g.sceneThreshold }),
  ...(g.frameEveryS !== undefined && { frameEveryS: g.frameEveryS }),
  ...(g.convertWith !== undefined && { convertWith: g.convertWith }),
  ...(g.converters !== undefined && { converters: g.converters }),
  ...(g.retention !== undefined && { retention: g.retention }),
});

const folderMediaOptions = (o: FolderOptions) => ({
  ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
  modelsDir: o.models ?? defaultModelsDir(),
  ...(o.sceneThreshold !== undefined && { sceneThreshold: o.sceneThreshold }),
  ...(o.frameEveryS !== undefined && { frameEveryS: o.frameEveryS }),
});

const folderSourceFor = async (
  index: Index,
  folder: string,
  o: FolderOptions,
  checkImages?: (hashes: string[]) => Promise<void>,
) => {
  checkOwn("index", index);
  const { fields, convertWith, removeSecrets, spaces } = await index.describe(readOptions());
  const source = createFolderSource(folder, {
    ...(checkImages && { checkImages }),
    sidecarFields: fields,
    ...(removeSecrets && { removeSecrets }),
    stateDir: o.state ?? defaultStateDir(),
    ...(o.converters !== undefined && { converters: o.converters }),
    convertWith: [...new Set([...(o.convertWith ?? []), ...(convertWith ?? [])])],
    ...(o.retention !== undefined && { retention: o.retention }),
    ...folderMediaOptions(o),
  });
  return { source, spaces };
};

/** The fields the surface's index declares: those of a folder's documents, a feed's episodes and a web page's. */
export const SURFACE_FIELDS = { ...FOLDER_FIELDS, ...FEED_FIELDS, ...WEB_FIELDS };

// Only the built-in lazy image space still needs its files checked at folder sync.
// An embedder supplied by a caller can have the same id and a different source.
const imageModels = new WeakMap<Embedder, string>();

export async function loadEmbedder(
  o: Pick<SurfaceOptions, "embedder" | "models">,
): Promise<Embedder> {
  if (typeof o.embedder === "object") return o.embedder;
  if (o.embedder === "scripted") return new ScriptedEmbedder();
  if (textImage()) return mediaLayout("image");
  const dir = o.models ?? defaultModelsDir();
  const image = lazyEmbedder(MODEL_MANIFEST, "image", () => loadSiglip2(dir));
  imageModels.set(image, dir);
  return image;
}

/** The audio–text space public audio is ranked in; without it an audio search cannot run. */
async function loadAudioSpace(g: SurfaceOptions): Promise<Embedder> {
  if (g.embedder === "scripted") return new ScriptedAudioEmbedder();
  const space = (await installedAudioModels(g.models ?? defaultModelsDir(), {}, g.speech))
    .spaces?.[0];
  if (space === undefined) {
    const piece = missingPiece("clap");
    throw new GroveIndexError("model_missing", `The audio model is not installed. ${piece.fix}`, {
      hint: piece.fix,
      details: piece.details,
    });
  }
  return space;
}

export interface PublicSurface {
  search: (query: PublicQuery) => Promise<PublicResult>;
  /** Copies a hit into the folder, then indexes the folder. */
  save: (hit: PublicHit) => Promise<SavedPublic & { indexed: SyncWritten }>;
}

/** Searching and saving public images, sounds and videos over one set of providers; the embedder loads on the first query and is kept. */
export function publicSurface(
  g: SurfaceOptions & FolderOptions,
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
      if (textImage()) throw missingMedia();
      // audio is ranked in the audio space alone: the image model is not loaded for it
      if (query.media === "audio") {
        return searchPublic(query, {
          audioEmbedder: await (audio ??= loadAudioSpace(g)),
          ...(g.ffmpeg !== undefined && { ffmpeg: g.ffmpeg }),
          modelsDir: g.models ?? defaultModelsDir(),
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
      const index = await (shared ? shared() : openSurfaceIndex(g));
      try {
        return { ...saved, indexed: await indexFolder(index, g.folder, folderOptions(g)) };
      } finally {
        if (!shared) await closeIndex(index);
      }
    },
  };
}

/** The server's key, from the environment variable named or `GROVEINDEX_API_KEY`. */
export function serverKey(variable: string = DEFAULT_KEY_VARIABLE): string {
  const key = process.env[variable];
  if (key) return key;
  throw new GroveIndexError("credential_missing", "No API key for the GroveIndex server.", {
    hint: `Set the environment variable ${variable} to the server's API key.`,
    details: { keyEnv: variable },
  });
}

function declaredFields(own: Fields): Fields {
  checkFields(own);
  for (const [name, type] of Object.entries(own)) {
    const builtIn = Object.hasOwn(SURFACE_FIELDS, name)
      ? SURFACE_FIELDS[name as keyof typeof SURFACE_FIELDS]
      : type;
    if (builtIn !== type)
      throw new GroveIndexError(
        "invalid_input",
        `The built-in field "${name}" is a ${builtIn}, not a ${type}.`,
        { details: { field: name } },
      );
  }
  return { ...SURFACE_FIELDS, ...own };
}

export async function surfaceModels(
  o: SurfaceOptions,
  load = loadEmbedder,
  later = false,
  queryOnly = false,
) {
  const localModels = o.embedder === undefined || o.embedder === "siglip2";
  const endpoint = o.textEndpoint && (await localTextEmbedder(o.textEndpoint));
  const embedder = await load(o);
  const audio =
    o.embedder === "scripted"
      ? {}
      : textImage()
        ? { spaces: localModels ? [mediaLayout("audio")] : [] }
        : await installedAudioModels(o.models ?? defaultModelsDir(), {}, o.speech);
  // Pending and sync share the source views across spaces. Hosted text must
  // keep its character-sized inputs and cache keys.
  const defaults =
    localModels && !o.spaces?.some((space) => hostedOf(space) && inputsOf(space).includes("text"));
  const spaces = [
    ...(defaults && !endpoint && !o.spaces?.some((space) => space.passageModel)
      ? [
          queryOnly
            ? queryTextModel(o.models ?? defaultModelsDir())
            : await loadTextModel(o.models ?? defaultModelsDir(), undefined, {
                later,
              }),
        ]
      : []),
    ...(o.embedder === "scripted" ? [new ScriptedAudioEmbedder()] : (audio.spaces ?? [])),
    ...(endpoint ? [endpoint] : []),
    ...(o.spaces ?? []),
  ];
  await queriesHere([embedder, ...spaces], o.models ?? defaultModelsDir());
  const { spaces: _audioSpaces, ...audioRest } = audio;
  return {
    embedder,
    spaces,
    ...(o.embedder === "scripted" && { transcriber: new ScriptedTranscriber() }),
    ...audioRest,
  };
}

export const folderIndexOptions = (o: SurfaceOptions) => ({
  ...(o.language !== undefined && { language: o.language }),
  ...(o.convertWith !== undefined && o.convertWith.length > 0 && { convertWith: o.convertWith }),
  ...(o.removeSecrets && { removeSecrets: true }),
  ...(o.embedWords === false && { embedWords: false }),
});

/** Reused by the collections of one shared process, all with the same model settings. */
export interface SharedModels {
  models?: Awaited<ReturnType<typeof surfaceModels>>;
  reranker?: Reranker;
}

export async function openSurfaceIndex(
  o: SurfaceOptions,
  {
    readOnly,
    store,
    fields: own = {},
    bodyLimit,
    load = loadEmbedder,
    sharedModels,
    mcpReranker,
    oneShot,
    rerankerDevice,
    idle,
  }: {
    readOnly?: boolean;
    oneShot?: "find" | "status";
    /** A short query can use CPU while the reranker needs the graph selected at setup. */
    rerankerDevice?: Device;
    /** It is not searched yet, so its models load on first use. */
    idle?: boolean;
    store?: StoreSpec;
    fields?: Fields;
    bodyLimit?: number;
    sharedModels?: SharedModels;
    mcpReranker?: import("./auto-reranker.ts").McpReranker;
    load?: typeof loadEmbedder;
  } = {},
): Promise<Index> {
  const collection = o.collection ?? "default";
  const fields = declaredFields(own);
  const localModels = o.embedder === undefined || o.embedder === "siglip2";
  const gte = o.reranker === GTE_RERANKER_MANIFEST.id;
  if ((gte || o.reranker === "bundled") && o.rerankWith === undefined) {
    if (o.server !== undefined)
      throw new GroveIndexError(
        "invalid_input",
        `The ${o.reranker} reranker applies to a local index; a server reranks as it was started.`,
        { hint: "Drop the reranker here, and start the server with it." },
      );
    if (
      gte &&
      ((typeof o.embedder === "object" && hostedOf(o.embedder)) || o.spaces?.some(hostedOf))
    )
      throw new GroveIndexError("invalid_input", "The GTE reranker runs only with local models.");
    if (!gte && (!localModels || o.spaces?.some(hostedOf)))
      throw new GroveIndexError(
        "invalid_input",
        "The bundled reranker runs only with the local models: beside hosted vectors it puts the right document first less often than no reranker.",
        { hint: 'Use "none", or a hosted reranker: <route>/<vendor>/<model>.' },
      );
  }
  if (o.server !== undefined) {
    return openIndex({
      backend: "server",
      url: o.server,
      key: serverKey(o.serverKeyEnv),
      collection,
      ...(o.embedWords === false && { embedWords: false }),
    });
  }
  const models =
    sharedModels?.models ??
    (await surfaceModels(o, load, store !== undefined, oneShot !== undefined));
  const reranker =
    o.rerankWith ??
    sharedModels?.reranker ??
    (oneShot !== "status" && (gte || o.reranker === "bundled")
      ? await withDevice(rerankerDevice ?? currentDevice(), () =>
          loadReranker(o.models ?? defaultModelsDir(), gte ? GTE_RERANKER_MANIFEST : undefined),
        )
      : undefined);
  if (sharedModels) {
    sharedModels.models = models;
    sharedModels.reranker = reranker;
  }
  const { embedder, spaces } = models;
  // A server's index can take minutes to come from its copy. What embeds a search's words loads
  // meanwhile, one model after the other. What fails here fails again when the server warms, which
  // reports it.
  if (store !== undefined && !idle)
    void (async () => {
      for (const space of textFirst([embedder, ...spaces])) await space.warm?.();
    })().catch(() => {});
  const index = await LocalIndex.open({
    dir: o.index ?? join(o.folder, ".gidx"),
    store,
    collection,
    ...models,
    ...(oneShot && { oneShot: true }),
    ...(reranker && { reranker }),
    mcpReranker,
    ...folderIndexOptions(o),
    fields,
    ...(bodyLimit !== undefined && { bodyLimit }),
    // A server's store is filled by its callers, not from a folder.
    ...(store === undefined && {
      unchanged: async (documents) => {
        const indexed = documents.filter((d) => d.origin === "folder");
        if (indexed.length === 0) return true;
        // `index` may name the index of a folder other than this one, which says nothing of it.
        return (await folderMatches(o.folder, indexed)) ?? o.index !== undefined;
      },
    }),
    ...(readOnly === true && { readOnly }),
  });
  if (!idle && mcpReranker) void mcpReranker.start(o, index);
  return index;
}

/** Whether all of a model's files are in the models folder. */
async function present(modelsDir: string, m: ModelManifest): Promise<boolean> {
  for (const f of m.files)
    if (!(await exists(join(modelFolder(modelsDir, m), f.path)))) return false;
  return true;
}

/** Embeds the words of searches with the local copy of each hosted space's model that is installed. */
export async function queriesHere(spaces: Embedder[], modelsDir: string): Promise<void> {
  for (const space of spaces) {
    const { route, vendor, model } = hostedOf(space) ?? {};
    if (
      `${route}/${vendor}/${model}` === `cloudflare/baai/${BGE_MANIFEST.id}` &&
      space.embedQueries === undefined &&
      (await present(modelsDir, BGE_MANIFEST))
    )
      embedQueriesHere(
        space,
        lazyQueries(() => loadTextModel(modelsDir, BGE_MANIFEST)),
      );
  }
}

/** The CLAP space and the chosen speech model, each only when all of its files are in the models folder. */
export async function installedAudioModels(
  modelsDir: string,
  loaders: {
    clap?: typeof loadClap;
    speech?: typeof loadSpeech;
  } = {},
  speechId?: string,
): Promise<{ spaces?: Embedder[]; transcriber?: Transcriber }> {
  const clap = (await present(modelsDir, CLAP_MANIFEST))
    ? ((await loaders.clap?.(modelsDir)) ??
      lazyEmbedder(CLAP_MANIFEST, "audio", () => loadClap(modelsDir)))
    : undefined;
  const chosen = speechId ?? (await runtimeSpeech(modelsDir));
  let speechReady = true;
  for (const m of speechManifests(chosen)) if (!(await present(modelsDir, m))) speechReady = false;
  const speech = speechReady
    ? ((await loaders.speech?.(chosen, modelsDir)) ??
      lazySpeech(speechModel(chosen), () => loadSpeech(chosen, modelsDir)))
    : undefined;
  return {
    ...(clap !== undefined && { spaces: [clap] }),
    ...(speech !== undefined && { transcriber: speech }),
  };
}

/** Records the browser pages are captured with when one is chosen (no choice keeps the recorded one), then installs and verifies the whole local baseline; returns each piece's readiness. */
export async function setup(
  o: Pick<SurfaceOptions, "models" | "state" | "speech" | "ffmpeg"> &
    Pick<SetupBaselineOptions, "cuda"> & { rerank?: boolean | "remembered" },
  onProgress?: (message: string) => void,
  browser: BrowserChoice = {},
  seams: Pick<
    SetupBaselineOptions,
    "download" | "installBrowser" | "localModels" | "pins" | "platform"
  > = {},
): Promise<
  BaselineReadiness & {
    gte?: { id: string; bytes: number; warning?: never } | { id: string; warning: string };
  }
> {
  if (Object.keys(browser).length > 0) {
    await recordBrowserChoice(o.state ?? defaultStateDir(), browser);
  }
  const modelsDir = o.models ?? defaultModelsDir();
  if (o.speech !== undefined) await chooseSpeech(modelsDir, o.speech);
  if (onProgress !== undefined && seams.localModels !== false) {
    const chosen = await chosenSpeech(modelsDir);
    onProgress("Speech models; choose one with `gidx setup --speech <id>`:");
    for (const line of describeSpeechModels(chosen)) onProgress(`  ${line}`);
    onProgress("The next `gidx index` hears again the recordings another model heard.");
  }
  const baseline = await setupBaseline({
    modelsDir,
    ...(o.cuda !== undefined && { cuda: o.cuda }),
    ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
    ...(onProgress !== undefined && { onProgress }),
    ...seams,
  });
  if (o.rerank === undefined) return baseline;
  const gte = await setupAutoReranker(
    { modelsDir, download: seams.download, onProgress },
    o.rerank,
    !!baseline.pieces.cuda?.installed,
  );
  return gte ? { ...baseline, gte } : baseline;
}

/** The MCP `setup` tool's install: `setup` itself, the baseline `gidx setup` installs, with no browser or speech choice, so the recorded ones are kept and installed. */
export function mcpSetup(
  o: Pick<SurfaceOptions, "models" | "state" | "ffmpeg">,
  seams: Pick<SetupBaselineOptions, "download" | "installBrowser" | "pins" | "platform"> = {},
): (options?: Pick<SetupBaselineOptions, "cuda">) => Promise<BaselineReadiness> {
  const { models, state, ffmpeg } = o;
  return ({ cuda = true } = {}) =>
    setup(
      {
        cuda,
        ...(models !== undefined && { models }),
        ...(state !== undefined && { state }),
        ...(ffmpeg !== undefined && { ffmpeg }),
      },
      undefined,
      {},
      seams,
    );
}

export type SyncChoices = { rebuild?: boolean | undefined; wait?: boolean | undefined };
const syncChoices = ({ rebuild, wait }: SyncChoices) => ({
  ...(rebuild !== undefined && { rebuild }),
  ...(wait !== undefined && { wait }),
});

/** Indexes the folder; documents convert with the converters the call and the collection's settings name. */
export async function indexFolder(
  index: Index,
  folder: string,
  o?: SyncChoices & { wait?: true | undefined } & FolderOptions,
): Promise<SyncWritten>;
export async function indexFolder(
  index: Index,
  folder: string,
  o?: SyncChoices & FolderOptions,
): Promise<SourceSyncResult>;
export async function indexFolder(
  index: Index,
  folder: string,
  { rebuild, wait, ...o }: SyncChoices & FolderOptions = {},
): Promise<SourceSyncResult> {
  let checkImages: ((hashes: string[]) => Promise<void>) | undefined;
  if (index instanceof LocalIndex) {
    for (const space of index.spaces) {
      const dir = imageModels.get(space);
      if (dir === undefined || space.ready?.()) continue;
      try {
        await assertModelFiles(dir);
      } catch (error) {
        if (!(error instanceof GroveIndexError) || error.code !== "model_missing") throw error;
        const versions = rebuild ? new Map<string, string>() : await index.folderVersions();
        if (
          await needsFolderModel(
            folder,
            versions,
            indexedInputs(space, index.spaces).includes("text"),
            folderMediaOptions(o),
          )
        )
          throw error;
        checkImages = async (hashes) => {
          if (!(await index.hasImageVectors(space, hashes))) throw error;
        };
      }
    }
  }
  const { source } = await folderSourceFor(index, folder, o, checkImages);
  return syncSource(index, source, syncChoices({ rebuild, wait }));
}

/**
 * The work `indexFolder` would do, conversions included (files, pages, and hosted conversions with
 * their price or "unknown"); it converts and embeds nothing.
 */
export async function pendingFolder(
  index: Index,
  folder: string,
  { rebuild, ...o }: { rebuild?: boolean } & FolderOptions & ReadOptions = {},
): Promise<PendingResult> {
  return withDeadline(o, async () => {
    const { source } = await folderSourceFor(index, folder, o);
    return pendingSource(index, source, {
      ...readOptions(),
      ...(rebuild !== undefined && { rebuild }),
    });
  });
}

type FeedOptions = {
  sceneThreshold?: number;
  frameEveryS?: number;
  feeds?: string[];
  opml?: string;
  /** The folder `opml` must lie in, by its real path. */
  within?: string;
  state?: string;
  ffmpeg?: string;
  models?: string;
  publicOnly?: boolean;
  rebuild?: boolean;
};

export function indexFeeds(index: Index, o: FeedOptions & { wait?: true }): Promise<SyncWritten>;
export function indexFeeds(
  index: Index,
  o: FeedOptions & { wait?: boolean },
): Promise<SourceSyncResult>;
export function indexFeeds(
  index: Index,
  {
    feeds,
    opml,
    within,
    state,
    ffmpeg,
    models,
    publicOnly,
    rebuild,
    wait,
    sceneThreshold,
    frameEveryS,
  }: FeedOptions & { wait?: boolean },
): Promise<SourceSyncResult> {
  const source = feedSource({
    ...(feeds !== undefined && { feeds }),
    ...(opml !== undefined && { opml }),
    ...(within !== undefined && { within }),
    cacheDir: join(state ?? defaultStateDir(), "feeds"),
    ...(publicOnly !== undefined && { publicOnly }),
    ...(ffmpeg !== undefined && { ffmpeg }),
    modelsDir: models ?? defaultModelsDir(),
    ...(sceneThreshold !== undefined && { sceneThreshold }),
    ...(frameEveryS !== undefined && { frameEveryS }),
  });
  return syncSource(index, source, syncChoices({ rebuild, wait }));
}

export function validateIgnoreRobots(
  ignoreRobots: boolean | undefined,
  hasAddress: boolean,
  surface: "cli" | "mcp",
): void {
  if (ignoreRobots && !hasAddress)
    throw badInput(
      surface === "cli"
        ? "--ignore-robots needs --url-file or --sitemap."
        : "ignoreRobots needs urls or sitemap.",
    );
}

export interface WebIndexOptions {
  urls?: string[];
  /** A file of page URLs, one per line. */
  urlFile?: string;
  sitemap?: string;
  /** Capture every page again. */
  rebuild?: boolean;
  /** False returns the jobs of an index that queues, instead of waiting for them. */
  wait?: boolean;
  /** Index pages robots.txt disallows. */
  ignoreRobots?: boolean;
  state?: string;
  /** The models folder holding the browser `gidx setup` installed. */
  models?: string;
  /** Renders changed pages; the recorded browser choice when absent. */
  capture?: () => Capture | Promise<Capture>;
  /** The service that captures changed pages, in place of any browser. */
  captureWith?: PageCapture;
  /** "provider-terms" accepts a service that is sent addresses under its own retention terms. */
  retention?: Retention;
}

type Skipped = { skipped: { url: string; reason: string }[] };

function webSourceFor(index: Index, o: WebIndexOptions, skipped: Skipped["skipped"]) {
  if (textImage() && !o.capture && !o.captureWith) throw missingMedia();
  const stateDir = o.state ?? defaultStateDir();
  return webSource({
    ...(o.urls !== undefined && { urls: o.urls }),
    ...(o.urlFile !== undefined && { urlFile: o.urlFile }),
    ...(o.sitemap !== undefined && { sitemap: o.sitemap }),
    stateDir,
    robots: o.ignoreRobots !== true,
    force: o.rebuild === true,
    onSkip: (url, reason) => skipped.push({ url, reason }),
    ...(o.captureWith !== undefined
      ? {
          captureWith: o.captureWith,
          isIndexed: async (id) => (await index.get({ id })) !== null,
          ...(o.retention !== undefined && { retention: o.retention }),
        }
      : {
          capture:
            o.capture ??
            (async () => {
              const choice = await readBrowserChoice(stateDir);
              const own = Object.keys(choice).length === 0;
              const executablePath = own
                ? browserExecutable(o.models ?? defaultModelsDir())
                : undefined;
              return playwrightCapture({
                ...choice,
                ...(executablePath !== undefined && { executablePath }),
              });
            }),
        }),
  });
}

/** What `indexWeb` would capture and embed. With `captureWith` it sends the service nothing: the pages to capture and their price are in `capture`. */
export async function pendingWeb(
  index: Index,
  o: WebIndexOptions & ReadOptions,
): Promise<PendingResult & Skipped> {
  const skipped: Skipped["skipped"] = [];
  const result = await pendingSource(index, webSourceFor(index, o, skipped), {
    ...(o.deadlineMs !== undefined && { deadlineMs: o.deadlineMs }),
    ...(o.signal !== undefined && { signal: o.signal }),
    ...(o.rebuild !== undefined && { rebuild: o.rebuild }),
  });
  return { ...result, skipped };
}

/** Indexes the pages a URL list, a URL file or a sitemap names, here, into any index; no link is followed. */
export async function indexWeb(
  index: Index,
  o: WebIndexOptions & { wait?: true },
): Promise<SyncWritten & Skipped>;
export async function indexWeb(
  index: Index,
  o: WebIndexOptions,
): Promise<SourceSyncResult & Skipped>;
export async function indexWeb(
  index: Index,
  o: WebIndexOptions,
): Promise<SourceSyncResult & Skipped> {
  const skipped: Skipped["skipped"] = [];
  const result = await syncSource(index, webSourceFor(index, o, skipped), syncChoices(o));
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
 * here, on this machine, also when the index is on a server.
 */
export async function folderStatus(
  index: Index,
  folder: string,
  { checkDrift, ...o }: FolderOptions & { checkDrift?: boolean } & ReadOptions = {},
): Promise<IndexStatus> {
  checkOwn("index", index);
  return withDeadline(o, async () => {
    const {
      decoders: _theirs,
      conversion: _own,
      retention: theirRetention,
      ...status
    } = await index.status({ ...readOptions(), ...(checkDrift === true && { checkDrift }) });
    const { source, spaces } = await folderSourceFor(index, folder, o);
    const localMedia =
      status.backend !== "server" &&
      spaces.some(
        (space) =>
          !space.hosted && (space.id === MODEL_MANIFEST.id || space.id === CLAP_MANIFEST.id),
      );
    const modelsDir = o.models ?? defaultModelsDir();
    checkDeadline();
    const decoders = source.decoders?.();
    checkDeadline();
    const conversion = await source.conversionStatus?.();
    checkDeadline();
    const hidden = await source.hidden?.();
    checkDeadline();
    const captureServices = await recordedServices(o.state ?? defaultStateDir());
    checkDeadline();
    const retention = [
      ...(theirRetention ?? []).filter((r) => r.kind === "embedder"),
      ...(conversion?.retention ?? []).map((r) => ({
        kind: "converter" as const,
        id: r.converter,
        retention: r.retention,
      })),
    ];
    return {
      ...status,
      ...(decoders !== undefined && { decoders }),
      ...(hidden && hidden.files + hidden.folders > 0 && { hidden }),
      ...(conversion !== undefined && { conversion }),
      ...(retention.length > 0 && { retention }),
      ...(captureServices.length > 0 && { captureServices }),
      cuda: await cudaInstalled(modelsDir),
      cudaMedia:
        currentDevice() !== "cpu" &&
        (localMedia ? (await probeCuda(modelsDir)).media : await knownCudaMedia(modelsDir)),
      providers: await readProviders(modelsDir),
      baseline: await baselineReadiness(modelsDir, {
        ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
        ...(o.speech !== undefined && { speech: o.speech }),
      }),
    };
  });
}

/**
 * Reads an example file; a file that cannot be read is `invalid_input` naming the path. An audio
 * file, or a video file's audio track, is decoded as the folder source decodes it (FFmpeg for all
 * but WAV) and sent as a 48 kHz mono 16-bit WAV, the form every indexed window has.
 */
export async function exampleFromFile(
  path: string,
  { ffmpeg, models, within }: { ffmpeg?: string; models?: string; within?: string } = {},
): Promise<Example> {
  let bytes: Buffer;
  try {
    bytes = await (within === undefined ? readFile(path) : readInside(path, [within]));
  } catch (e) {
    throw new GroveIndexError("invalid_input", `Cannot read the example file "${path}".`, {
      hint: "Give the path of a readable image or audio file.",
      details: { file: path, reason: (e as NodeJS.ErrnoException).code ?? String(e) },
      cause: e,
    });
  }
  const opened = within === undefined ? undefined : () => openReal(path, [within]);
  if ((await mediaOf(path, opened)) === undefined) return { image: bytes.toString("base64") };
  const sound = await soundOf(new Uint8Array(bytes), {
    ...(ffmpeg === undefined ? {} : { ffmpeg }),
    modelsDir: models ?? defaultModelsDir(),
  });
  return { audio: toBase64(sound) };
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
  if (anchor.attachment) {
    const { attachment, ...place } = anchor;
    const at = momentOf(place as Anchor);
    return `in ${attachment.join(" › ")}${at ? `, ${at}` : ""}`;
  }
  if ("startS" in anchor) return `${clock(anchor.startS)}–${clock(anchor.endS)}`;
  if ("page" in anchor) return `page ${anchor.page}`;
  if ("slide" in anchor) return `slide ${anchor.slide}`;
  if ("sheet" in anchor) return `${anchor.sheet}!${anchor.range}`;
  if ("section" in anchor) return anchor.section.join(" > ");
  return "fragment" in anchor ? `#${anchor.fragment}` : undefined;
}
