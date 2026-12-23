import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

/** What the queue keeps beside its ledger: submitted documents and the vectors of finished spans. */
export interface IngestFiles {
  save(name: string, bytes: Uint8Array): Promise<void>;
  load(name: string): Promise<Uint8Array | undefined>;
  drop(name: string): Promise<void>;
  /** Every file, and when it was written. */
  list(): AsyncIterable<{ name: string; at: number }>;
}

/** The files of an index kept in a folder, under `<dir>/ingest/`. */
export function localIngestFiles(dir: string): IngestFiles {
  const at = (name: string) => join(dir, "ingest", name);
  return {
    async save(name, bytes) {
      const path = at(name);
      const part = `${path}.${randomUUID()}`;
      await mkdir(dirname(path), { recursive: true });
      try {
        await writeFile(part, bytes);
        await rename(part, path);
      } finally {
        await rm(part, { force: true });
      }
    },
    load: (name) =>
      readFile(at(name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }),
    drop: (name) => rm(at(name), { force: true }),
    async *list() {
      const names = await readdir(at(""), { recursive: true }).catch(() => []);
      for (const name of names) {
        const found = await stat(at(name)).catch(() => undefined);
        if (found?.isFile()) yield { name: name.replaceAll(sep, "/"), at: found.mtimeMs };
      }
    },
  };
}
