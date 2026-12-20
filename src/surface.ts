/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Example, type Index, type SyncResult, syncSource } from "./contract.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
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
  const embedder =
    o.embedder === "scripted"
      ? new ScriptedEmbedder()
      : await loadSiglip2(o.models ?? defaultModelsDir());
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

export async function exampleFromFile(path: string): Promise<Example> {
  return { image: (await readFile(path)).toString("base64") };
}

export async function closeIndex(index: Index): Promise<void> {
  const closable = index as { close?: () => unknown };
  if (typeof closable.close === "function") await closable.close();
}
