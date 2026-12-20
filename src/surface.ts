/** What the command line and the MCP server share: opening the index of a plain folder and the few verbs on it. UI-free. */
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { type Example, type Index, type SyncResult, syncSource } from "./contract.ts";
import { AUDIO_EXTENSIONS } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { FOLDER_FIELDS, folderSource } from "./folder.ts";
import { openIndex } from "./open-index.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "./scripted.ts";
import { setupModel } from "./setup.ts";
import type { Anchor } from "./source.ts";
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
  /** The FFmpeg binary for audio other than WAV. */
  ffmpeg?: string;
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
    ...(o.embedder === "scripted" && {
      spaces: [new ScriptedAudioEmbedder()],
      transcriber: new ScriptedTranscriber(),
    }),
    ...(o.ffmpeg !== undefined && { ffmpeg: o.ffmpeg }),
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
  { ffmpeg, ...o }: { rebuild?: boolean; ffmpeg?: string } = {},
): Promise<SyncResult> {
  return syncSource(index, folderSource(folder, ffmpeg === undefined ? {} : { ffmpeg }), o);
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
      hint: "Give the path of a readable image or audio file.",
      details: { file: path, reason: (e as NodeJS.ErrnoException).code ?? String(e) },
      cause: e,
    });
  }
  const data = bytes.toString("base64");
  return AUDIO_EXTENSIONS.has(extname(path).slice(1).toLowerCase())
    ? { audio: data }
    : { image: data };
}

export async function closeIndex(index: Index): Promise<void> {
  const closable = index as { close?: () => unknown };
  if (typeof closable.close === "function") await closable.close();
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
