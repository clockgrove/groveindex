/** The files of the documents that wait in the queue. */
import { randomUUID } from "node:crypto";
import { privateFolder, syncFolders } from "../durable.ts";
import type { IndexStatus } from "../contract/status.ts";
import { rmSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { queueFormat, queueFormatOf, readsQueueFormat } from "../index-format.ts";
import { type FieldValue } from "../store.ts";
import { KEEP_VERSIONS_MS } from "./compact.ts";
import { LanceRemovals } from "./removals.ts";

/** Where a folder keeps the documents of requests that wait in its ledger, as they were sent. */
export const QUEUE_FOLDER = "queue";

export abstract class LanceQueueFiles extends LanceRemovals {
  /** Writes a queue file under a random name. It is on the disk when this returns. */
  async queueFile(bytes: Uint8Array): Promise<string> {
    const folder = join(this.dir, QUEUE_FOLDER);
    await privateFolder(this.dir);
    const made = await mkdir(folder, { recursive: true });
    const name = randomUUID();
    const part = join(folder, `${name}.part`);
    await writeFile(part, bytes, { flush: true });
    await rename(part, join(folder, name));
    await syncFolders(folder, made ? this.dir : folder);
    // As the ledger names it: its place in the folder, which is its name in a copy too.
    return `${QUEUE_FOLDER}/${name}`;
  }

  /**
   * Writes the queue files again that hold more than what waits: without the documents that were
   * saved, removed or replaced since, and with the patched values in place of those sent. Answers
   * false when one is in a format that this release does not read, and is left as it is.
   */
  protected async trimQueue(): Promise<boolean> {
    let all = true;
    const ledger = await this.ledger(true);
    for (const [name, waiting] of ledger.outgrown()) {
      const bytes = await readFile(join(this.dir, name)).catch((error: NodeJS.ErrnoException) => {
        // Its last document was settled meanwhile.
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!bytes) continue;
      if (!readsQueueFormat(queueFormat(bytes))) {
        all = false;
        continue;
      }
      const file = JSON.parse(bytes.toString()) as {
        documents: Record<
          string,
          { fields?: Record<string, FieldValue>; content?: { views?: { part?: string }[] } }
        >;
        sourcePaths?: Record<string, string>;
      };
      for (const part of [file.documents, file.sourcePaths ?? {}])
        for (const id of Object.keys(part)) if (!waiting.has(id)) delete part[id];
      for (const [id, patched] of waiting) {
        const sent = file.documents[id];
        if (sent && patched) sent.fields = { ...sent.fields, ...patched };
      }
      const now = Buffer.from(JSON.stringify(file));
      if (now.equals(bytes)) continue;
      const next = await this.queueFile(now);
      // The media of the documents that still wait stays with them, and the rest goes.
      const parts = Object.values(file.documents).flatMap((doc) =>
        (doc.content?.views ?? []).flatMap((v) => (v.part ? [`${QUEUE_FOLDER}/${v.part}`] : [])),
      );
      const { named, gone } = ledger.refile(name, next, parts);
      await rm(join(this.dir, named ? name : next), { force: true });
      for (const part of gone)
        ledger.write(() => {
          if (!ledger.named(part)) rmSync(join(this.dir, part), { force: true });
        });
    }
    return all;
  }

  /** The formats of the waiting queue files that were looked at. A file never changes. */
  private queueFormats = new Map<string, number>();

  /** The waiting documents whose queue files are in a format this release does not read. */
  async newerWork(collection: string): Promise<IndexStatus["newerWork"]> {
    const seen = new Map<string, number>();
    const formats = new Set<number>();
    let documents = 0;
    for (const waiting of (await this.ledger())?.waitingFiles(collection) ?? []) {
      const { file } = waiting;
      const format = this.queueFormats.get(file) ?? (await queueFormatOf(join(this.dir, file)));
      // Its last document was settled meanwhile.
      if (format === undefined) continue;
      seen.set(file, format);
      if (readsQueueFormat(format)) continue;
      formats.add(format);
      documents += waiting.documents;
    }
    this.queueFormats = seen;
    return documents ? { documents, formats: [...formats].sort((a, b) => a - b) } : undefined;
  }

  /**
   * Deletes the queue files from before `cutoff` that no waiting work names. Answers whether one
   * was left for being too new.
   */
  protected async sweepQueue(cutoff: number): Promise<boolean> {
    // A file is written before the ledger names it, so a new one is never a stray, whatever the
    // caller's hurry. What a removed document was sent in went when its work was settled.
    const before = Math.min(cutoff, Date.now() - KEEP_VERSIONS_MS);
    const named = new Set((await this.ledger())?.files() ?? []);
    const folder = join(this.dir, QUEUE_FOLDER);
    let left = false;
    for (const name of await readdir(folder).catch(() => [])) {
      if (named.has(`${QUEUE_FOLDER}/${name}`)) continue;
      const found = await stat(join(folder, name)).catch(() => undefined);
      if (!found) continue;
      if (found.mtimeMs < before) await rm(join(folder, name), { force: true });
      else left = true;
    }
    return left;
  }
}
