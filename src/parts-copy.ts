/**
 * Parts on their way to a folder's copy in a bucket, ahead of the job that names them. A recording
 * is many large files, and a publish holds every later save until its files are sent; sent ahead,
 * they are in the bucket when the job is recorded, and the publish that carries it sends none.
 *
 * The ledger lists each part from before its first byte is sent until a landed record names it,
 * so nothing deletes it meanwhile. A part whose job never came is deleted once nothing here could
 * still name it.
 */
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { GroveIndexError } from "./errors.ts";
import type { Ledger } from "./ledger.ts";
import { type Held, lock } from "./ledger-lock.ts";
import { PARTS_FOLDER, partNames } from "./parts.ts";

export interface AheadOptions {
  dir: string;
  ledger: Ledger;
  closed: AbortSignal;
  /** Creates a file of the copy from a file here. With `check`, only if the copy lacks it. */
  create(upload: { key: string; size: number; from: string }, check: boolean): Promise<void>;
}

export class PartsAhead {
  private readonly o: AheadOptions;
  /** The parts this program is sending. */
  private readonly flying = new Map<string, Promise<void>>();

  constructor(options: AheadOptions) {
    this.o = options;
  }

  /**
   * Answers when the copy holds every one of these parts. A part that is there is not sent again,
   * and one that is being sent is waited for.
   */
  async send(parts: { key: string; from: string }[]): Promise<void> {
    const { dir, ledger, closed } = this.o;
    const keys = parts.map(({ key }) => key);
    try {
      // A part is listed while nothing deletes from the copy: a delete that runs has worked out
      // what to delete, and one that comes later finds the part listed.
      const known = ledger.ahead();
      const held: Held | undefined = keys.every((key) => known.has(key))
        ? undefined
        : await lock(dir, "delete", { signal: closed, timeoutMs: Number.POSITIVE_INFINITY });
      let listed: ReturnType<Ledger["sendAhead"]>;
      try {
        listed = ledger.write(() => {
          const listed = ledger.sendAhead(keys);
          ledger.deleted(listed.deleting);
          return listed;
        });
      } finally {
        held?.release();
      }
      const { left, fresh } = listed;
      const mine = parts.filter(({ key }) => left.includes(key) && !this.flying.has(key));
      for (const { key, from } of mine) {
        const sent = (async () => {
          let size: number;
          try {
            size = statSync(from).size;
          } catch (error) {
            throw gone(key, error);
          }
          await this.o.create({ key, size, from }, !fresh.includes(key));
          ledger.sentAhead([key]);
        })().finally(() => this.flying.delete(key));
        sent.catch(() => {});
        this.flying.set(key, sent);
      }
      const waited = await Promise.allSettled(left.map((key) => this.flying.get(key)));
      const failed = waited.find((one) => one.status === "rejected");
      if (failed) throw failed.reason;
    } catch (error) {
      if (error instanceof GroveIndexError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw gone("", error);
      throw new GroveIndexError(
        "unavailable",
        "The index's copy in the bucket did not take the document's media.",
        { hint: "Send it again: what the copy has is not sent twice.", cause: error },
      );
    }
  }

  /** The parts sent ahead, which a copy keeps whether or not a record names them yet. */
  names(): string[] {
    return [...this.o.ledger.ahead().keys()];
  }

  /**
   * Lists for deletion the parts sent ahead that no job names and none can still come to name:
   * their bytes are no longer kept here for a request that is sent again.
   */
  orphans(): boolean {
    const { dir, ledger } = this.o;
    const named = new Set(ledger.files());
    const root = join(dir, PARTS_FOLDER);
    let folders: string[] = [];
    try {
      folders = readdirSync(root);
    } catch {}
    const gone = this.names().filter((key) => {
      if (named.has(key) || this.flying.has(key)) return false;
      const name = partNames([key])[0]!.slice(0, 64);
      return !folders.some((folder) => existsSync(join(root, folder, name)));
    });
    ledger.write(() => {
      ledger.dropAhead(gone);
      ledger.toDelete(gone);
    });
    return gone.length > 0;
  }
}

const gone = (part: string, cause: unknown) =>
  new GroveIndexError("unavailable", "A part went while its document was taken.", {
    details: { ...(part && { part }), retryAfterMs: 0 },
    cause,
  });
