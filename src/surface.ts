/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Example, type Index, type SyncResult, syncSource } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import type { Embedder } from "./embedder.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
import { publicProviders } from "./public/providers.ts";
import { type SavedPublic, savePublic } from "./public/save.ts";
import type { PublicHit } from "./public/provider.ts";
import { type PublicQuery, type PublicResult, searchPublic } from "./public/search.ts";
import { ScriptedEmbedder } from "./scripted.ts";
import { setupModel } from "./setup.ts";
import { loadSiglip2 } from "./siglip2.ts";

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
  embedder?: "siglip2" | "scripted";
}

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
  return o.embedder === "scripted"
    ? new ScriptedEmbedder()
    : await loadSiglip2(o.models ?? defaultModelsDir());
}

export interface PublicSurface {
  search: (query: PublicQuery) => Promise<PublicResult>;
  /** Copies a hit into the folder, then indexes the folder. */
  save: (hit: PublicHit) => Promise<{ saved: SavedPublic; indexed: SyncResult }>;
}

/** Searching and saving public images over one set of providers; the embedder loads on the first query and is kept. */
export function publicSurface(
  g: SurfaceOptions,
  /** The index to sync after a save, left open; a new one is opened and closed when absent. */
  shared?: () => Promise<Index>,
): PublicSurface {
  let embedder: Promise<Embedder> | undefined;
  const providers = publicProviders();
  return {
    search: async (query) => {
      // a dry run makes no request and embeds nothing: it needs no model
      if (query.dryRun === true) return searchPublic(query, { providers });
      embedder ??= loadEmbedder(g);
      return searchPublic(query, { embedder: await embedder, providers });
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

/** Searches public image libraries. */
export function publicSearch(
  o: Pick<SurfaceOptions, "embedder" | "models">,
): (query: PublicQuery) => Promise<PublicResult> {
  return publicSurface({ folder: "", ...o }).search;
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
  return openIndex({
    backend: "local",
    dir: o.index ?? join(o.folder, ".gidx"),
    collection,
    embedder,
    fields: FOLDER_FIELDS,
    ...(readOnly === true && { readOnly }),
  });
}

export function setup(
  o: Pick<SurfaceOptions, "models">,
  onProgress?: (message: string) => void,
): Promise<{ dir: string }> {
  return setupModel({
    modelsDir: o.models ?? defaultModelsDir(),
    ...(onProgress !== undefined && { onProgress }),
  });
}

export function indexFolder(
  index: Index,
  folder: string,
  o: { rebuild?: boolean } = {},
): Promise<SyncResult> {
  return syncSource(index, folderSource(folder), o);
}

/** Reads an example file; a file that cannot be read is `invalid_input` naming the path. */
export async function exampleFromFile(path: string): Promise<Example> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (e) {
    throw new GroveIndexError("invalid_input", `Cannot read the example file "${path}".`, {
      hint: "Give the path of a readable image file.",
      details: { file: path, reason: (e as NodeJS.ErrnoException).code ?? String(e) },
      cause: e,
    });
  }
  return { image: bytes.toString("base64") };
}

export async function closeIndex(index: Index): Promise<void> {
  const closable = index as { close?: () => unknown };
  if (typeof closable.close === "function") await closable.close();
}
