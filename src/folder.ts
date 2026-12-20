/** A plain folder as a source: each file is a document whose id is its path relative to the folder. */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { GroveIndexError } from "./errors.ts";
import type { LoadedDocument, Source, SourceDocument } from "./source.ts";
import type { Fields } from "./store.ts";

export const FOLDER_FIELDS: Fields = {
  folder: "string",
  name: "string",
  ext: "string",
  size: "number",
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

export function folderSource(dir: string): Source {
  const root = resolve(dir);

  async function walk(rel: string, out: SourceDocument[]): Promise<void> {
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const relPath = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(relPath, out);
      else if (e.isFile()) {
        const abs = join(root, relPath);
        const s = await stat(abs);
        const sidecar = await readSidecar(abs);
        out.push({
          id: relPath,
          path: relPath,
          uri: pathToFileURL(abs).href,
          version: `${s.size}:${s.mtimeMs}${sidecar ? `+${sidecar.stamp}` : ""}`,
          fields: {
            folder: rel,
            name: basename(e.name),
            ext: extname(e.name).slice(1).toLowerCase(),
            size: s.size,
            ...sidecar?.fields,
          },
        });
      }
    }
  }

  return {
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
      await walk("", out);
      return out;
    },
    async load(doc: SourceDocument): Promise<LoadedDocument> {
      const bytes = new Uint8Array(await readFile(resolveInside(root, doc.path)));
      return { bytes, views: [{ view: "", image: bytes }] };
    },
  };
}
