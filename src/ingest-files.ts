import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { syncFolders } from "./durable.ts";
import { sha256Hex } from "./source.ts";

/** What the queue keeps beside its ledger: submitted documents and the vectors of finished spans. */
export interface IngestFiles {
  save(name: string, bytes: Uint8Array): Promise<void>;
  load(name: string): Promise<Uint8Array | undefined>;
  has(name: string): Promise<boolean>;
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
      const made = await mkdir(dirname(path), { recursive: true });
      try {
        // A job is answered once its documents are here, so they survive a power cut.
        await writeFile(part, bytes, { flush: true });
        await rename(part, path);
        await syncFolders(dirname(path), dirname(made ?? path));
      } finally {
        await rm(part, { force: true });
      }
    },
    load: (name) =>
      readFile(at(name)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      }),
    has: (name) =>
      stat(at(name)).then(
        () => true,
        () => false,
      ),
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

/** Where each item's result waits for the writer, under the claim it was made with. */
export interface IngestResults {
  /** Returns false when the claim already has a result for the item. */
  stage(item: string, token: string, bytes: Uint8Array): Promise<boolean>;
  /** The size of a result that was written, without reading it. */
  staged(item: string, token: string): Promise<number | undefined>;
  result(item: string, token: string): Promise<Uint8Array | undefined>;
  discard(item: string, token: string): Promise<void>;
}

export const itemName = (item: string) => sha256Hex(JSON.stringify(item));

export const resultName = (item: string, token: string) => `staging/${itemName(item)}/${token}`;

/** The results of an index kept in a folder. */
export function localResults(dir: string): IngestResults {
  const files = localIngestFiles(dir);
  return {
    async stage(item, token, bytes) {
      await files.save(resultName(item, token), bytes);
      return true;
    },
    staged: async (item, token) =>
      (await stat(join(dir, "ingest", resultName(item, token))).catch(() => undefined))?.size,
    result: (item, token) => files.load(resultName(item, token)),
    async discard(item, token) {
      const name = resultName(item, token);
      await files.drop(name);
      // The folder held the item's results alone. It stays while another claim's is there.
      await rmdir(join(dir, "ingest", dirname(name))).catch(() => {});
    },
  };
}
