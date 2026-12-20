/**
 * A plain folder as a source: each file is a document whose id is its path relative to the folder.
 * An image file is one image view. An audio file (by extension) has media `audio` and is cut into
 * 10-second mono 48 kHz windows, one `audio` view each with its start and end. WAV decodes in
 * GroveIndex's own code; any other format decodes through FFmpeg, and without FFmpeg it yields no
 * views and is indexed by its text and fields alone. Such a file's version says so, so it is loaded
 * again once FFmpeg is found.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  AUDIO_EXTENSIONS,
  audioDecoders,
  audioWindows,
  decodeAudio,
  encodeWav,
  isWav,
  resolveFfmpeg,
} from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { type LoadedDocument, type Source, type SourceDocument, sha256Hex } from "./source.ts";
import type { Fields } from "./store.ts";

export const FOLDER_FIELDS: Fields = {
  folder: "string",
  name: "string",
  ext: "string",
  size: "number",
  media: "string",
  provider: "string",
  licence: "string",
  licenceVersion: "string",
  licenceUrl: "string",
  attribution: "string",
  landing: "string",
  creator: "string",
};

const SIDECAR_KEYS = [
  "provider",
  "licence",
  "licenceVersion",
  "licenceUrl",
  "attribution",
  "landing",
  "creator",
] as const;

/** The provenance a saved public image keeps in its hidden sidecar `.<name>.public.json`; nothing when absent. A sidecar that cannot be read or parsed throws. */
async function readSidecar(
  abs: string,
): Promise<{ fields: Record<string, string>; stamp: string } | undefined> {
  const path = join(dirname(abs), `.${basename(abs)}.public.json`);
  let text: string;
  let s: Awaited<ReturnType<typeof stat>>;
  try {
    [text, s] = await Promise.all([readFile(path, "utf8"), stat(path)]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new GroveIndexError("invalid_input", `The public sidecar "${path}" is not JSON.`, {
      hint: "Save the hit again, or delete the sidecar and its image.",
      details: { path, error: e instanceof Error ? e.message : String(e) },
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GroveIndexError("invalid_input", `The public sidecar "${path}" is not an object.`, {
      hint: "Save the hit again, or delete the sidecar and its image.",
      details: { path },
    });
  }
  const fields: Record<string, string> = {};
  for (const key of SIDECAR_KEYS) {
    const v = (parsed as Record<string, unknown>)[key];
    if (typeof v === "string") fields[key] = v;
  }
  return { fields, stamp: `${s.size}:${s.mtimeMs}` };
}

/** `file` resolved against `dir`; throws `invalid_input` when the result is outside `dir`. */
export function resolveInside(dir: string, file: string): string {
  const root = resolve(dir);
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new GroveIndexError("invalid_input", `"${file}" is not inside the folder.`, {
      hint: "Give a path relative to the folder, without `..`.",
      details: { folder: dir, file },
    });
  }
  return abs;
}

/** Audio bytes as a loaded document: 10-second windows, or no views, and a hash saying so, when FFmpeg is needed and absent. */
export async function audioDocument(
  bytes: Uint8Array,
  options: { ffmpeg?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<LoadedDocument> {
  const ffmpeg = isWav(bytes) ? null : resolveFfmpeg(options);
  if (ffmpeg === null && !isWav(bytes)) {
    // Its hash differs from the decoded file's, so the views are written once FFmpeg appears.
    return { bytes, sha256: sha256Hex(`no-ffmpeg:${sha256Hex(bytes)}`), views: [] };
  }
  const samples = await decodeAudio(bytes, { ffmpeg });
  const views = audioWindows(samples).map((w, i) => ({
    view: `w${i}`,
    kind: "audio" as const,
    anchor: { startS: w.startS, endS: w.endS },
    audio: encodeWav(w.samples),
  }));
  return { bytes, views };
}

export function folderSource(
  dir: string,
  options: { ffmpeg?: string; env?: NodeJS.ProcessEnv } = {},
): Source {
  const root = resolve(dir);

  async function walk(
    rel: string,
    out: SourceDocument[],
    ffmpeg: () => string | null,
  ): Promise<void> {
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const relPath = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(relPath, out, ffmpeg);
      else if (e.isFile()) {
        const abs = join(root, relPath);
        const ext = extname(e.name).slice(1).toLowerCase();
        const s = await stat(abs);
        const sidecar = await readSidecar(abs);
        // Audio FFmpeg would decode, while no FFmpeg is found, loads with no views: its version
        // records that, so the file is stale, and decoded, once FFmpeg appears.
        const undecoded = AUDIO_EXTENSIONS.has(ext) && ext !== "wav" && ffmpeg() === null;
        out.push({
          id: relPath,
          path: relPath,
          uri: pathToFileURL(abs).href,
          version: `${s.size}:${s.mtimeMs}${undecoded ? ":no-ffmpeg" : ""}${sidecar ? `+${sidecar.stamp}` : ""}`,
          fields: {
            folder: rel,
            name: basename(e.name),
            ext,
            size: s.size,
            media: AUDIO_EXTENSIONS.has(ext) ? "audio" : "image",
            ...sidecar?.fields,
          },
        });
      }
    }
  }

  return {
    origin: "folder",
    async list() {
      const ok = await stat(root).then(
        (s) => s.isDirectory(),
        () => false,
      );
      if (!ok) {
        throw new GroveIndexError("invalid_input", `"${dir}" is not a folder.`, {
          hint: "Give the path of an existing folder.",
          details: { folder: dir },
        });
      }
      const out: SourceDocument[] = [];
      let found: string | null | undefined;
      await walk("", out, () => {
        if (found === undefined) found = resolveFfmpeg(options);
        return found;
      });
      return out;
    },
    async load(doc: SourceDocument): Promise<LoadedDocument> {
      const bytes = new Uint8Array(await readFile(resolveInside(root, doc.path)));
      if (!AUDIO_EXTENSIONS.has(extname(doc.path).slice(1).toLowerCase())) {
        return { bytes, views: [{ view: "", image: bytes }] };
      }
      return audioDocument(bytes, options);
    },
    decoders: () => audioDecoders(options),
  };
}
