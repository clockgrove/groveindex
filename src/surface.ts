/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Example, type Index, type SyncResult, syncSource } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import type { Embedder } from "./embedder.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
import { publicProviders } from "./public/providers.ts";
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

/** Searches public image libraries; the embedder loads on the first query and is kept. */
export function publicSearch(
  o: Pick<SurfaceOptions, "embedder" | "models">,
): (query: PublicQuery) => Promise<PublicResult> {
  let embedder: Promise<Embedder> | undefined;
  const providers = publicProviders();
  return async (query) => {
    embedder ??= loadEmbedder(o);
    return searchPublic(query, { embedder: await embedder, providers });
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

/** The package's version, from its package.json. */
export const packageVersion = (
  JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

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
