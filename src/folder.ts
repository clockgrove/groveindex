/** A plain folder as a source: each file is a document whose id is its path relative to the folder. */
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { GroveIndexError } from "./errors.ts";
import type { LoadedDocument, Source, SourceDocument } from "./source.ts";
import type { Fields } from "./store.ts";

export const FOLDER_FIELDS: Fields = {
  folder: "string",
  name: "string",
  ext: "string",
  size: "number",
};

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
        out.push({
          id: relPath,
          path: relPath,
          uri: pathToFileURL(abs).href,
          version: `${s.size}:${s.mtimeMs}`,
          fields: {
            folder: rel,
            name: basename(e.name),
            ext: extname(e.name).slice(1).toLowerCase(),
            size: s.size,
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
      await walk("", out);
      return out;
    },
    async load(doc: SourceDocument): Promise<LoadedDocument> {
      const bytes = new Uint8Array(await readFile(resolveInside(root, doc.path)));
      return { bytes, views: [{ view: "", image: bytes }] };
    },
  };
}
