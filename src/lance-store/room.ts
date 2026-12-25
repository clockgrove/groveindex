/** The disk of the folder, and what a write needs of it. */
import { folderBytes, freeBytes } from "../durable.ts";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { GroveIndexError } from "../errors.ts";
import { staged } from "../telemetry.ts";
import { LanceTables } from "./tables.ts";

/** What SQLite's file beside the ledger grows to before it is folded in: 1,000 pages of 4 KiB. */
const LEDGER_ROOM = 4 * 1024 * 1024;
const fullDisk = (dir: string, free: number, needed: number) =>
  new GroveIndexError("disk_full", `The disk of the index folder ${dir} is almost full.`, {
    hint: "Free some space or grow the disk, then send the documents again. Searches and removals go on.",
    details: { path: dir, freeBytes: free, neededBytes: needed },
  });
const overLimit = (dir: string, free: number, needed: number, limitBytes: number) =>
  new GroveIndexError("disk_full", `The index folder ${dir} has almost reached its disk limit.`, {
    hint: "Raise the limit or remove documents, then send the documents again. Searches and removals go on.",
    details: { path: dir, freeBytes: free, neededBytes: needed, limitBytes },
  });

/**
 * What the saves of this process that were let in are still to write, by folder: the disk does not
 * show those bytes yet. One save at a time is let in, so that each sees what the others have.
 */
const admissions = new Map<string, { reserved: number; turn: Promise<unknown> }>();

export abstract class LanceRoom extends LanceTables {
  // Defined by the subjects that build on this one.
  abstract upkeepSoon(): void;
  abstract tendLater(): void;

  /** The bytes of the documents table, its indexes included, and of its indexes, as last measured. */
  protected usage?: { table: number; indexes: number };

  /** What is in use, without the replaced files that wait to go. */
  protected async measured() {
    this.usage ??= await this.inUse().catch(async () => {
      // LanceDB cannot say: all that is there, which is never less.
      const root = this.folderOf(this.layout.rowsName);
      return { table: await folderBytes(root), indexes: await folderBytes(join(root, "_indices")) };
    });
    return this.usage;
  }

  private async inUse() {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return { table: 0, indexes: 0 };
    let indexes = 0;
    for (const { name, sizeBytes } of await t.listIndices()) {
      if (sizeBytes === undefined) throw new Error(`LanceDB gives no size for the index ${name}.`);
      indexes += sizeBytes;
    }
    return { table: (await t.stats()).totalBytes, indexes };
  }

  /** The bytes the folder may still take: what its disk has free, or less under its own limit. */
  private async free(): Promise<number> {
    return Math.min(await this.freeOnDisk(), await this.underLimit());
  }

  private freeOnDisk(): Promise<number> {
    return (this.options.freeBytes ?? freeBytes)(this.dir);
  }

  private async underLimit(): Promise<number> {
    const { diskLimit } = this.options;
    if (diskLimit === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(0, diskLimit - (await folderBytes(this.dir)));
  }

  /**
   * Refuses a save of `bytes` with `disk_full` when the disk, or the folder's own limit, has no
   * room for it beside the ledger and what erasing a removal needs: the indexes are written again
   * whole. A removal is never refused. The room is the save's until it calls what this answers,
   * once its files are written or it has failed.
   */
  async room(bytes: number): Promise<() => void> {
    await mkdir(this.dir, { recursive: true });
    // Media that was sent and that no job came to name makes way first.
    const { withRoom } = await import("../parts.ts");
    const dir = resolve(this.dir);
    const folder = admissions.get(dir) ?? { reserved: 0, turn: Promise.resolve() };
    admissions.set(dir, folder);
    const admitted = folder.turn.then(async () => {
      // Read before the disk is: a save that ends meanwhile counts twice, and never not at all.
      await withRoom(this.dir, () => this.roomNow(bytes, folder.reserved));
      folder.reserved += bytes;
    });
    folder.turn = admitted.catch(() => {});
    await staged("room", () => admitted);
    let held = true;
    return () => {
      if (held) folder.reserved -= bytes;
      held = false;
    };
  }

  /** As `room`, of the disk as it is, beside `reserved` bytes that other saves are still to write. */
  async roomNow(bytes: number, reserved = 0): Promise<void> {
    const needed = bytes + LEDGER_ROOM + (await this.measured()).indexes;
    const { diskLimit } = this.options;
    const [onDisk, allowed] = [await this.freeOnDisk(), await this.underLimit()].map((free) =>
      Math.max(0, free - reserved),
    ) as [number, number];
    const free = Math.min(onDisk, allowed);
    this.short = free < needed;
    if (!this.short) return;
    // What is replaced makes room, now or once it has waited long enough.
    this.upkeepSoon();
    this.tendLater();
    throw diskLimit !== undefined && allowed < onDisk
      ? overLimit(this.dir, free, needed, diskLimit)
      : fullDisk(this.dir, free, needed);
  }

  /** Whether the disk has room for a small save. */
  async hasRoom(): Promise<boolean> {
    return (await this.free()) >= LEDGER_ROOM + (await this.measured()).indexes;
  }

  /** The disk's free bytes, and whether they are fewer than one upkeep of the table can need. */
  async disk(): Promise<{ freeBytes: number; low: boolean } | undefined> {
    if (!existsSync(this.dir)) return undefined;
    const free = await this.free();
    return { freeBytes: free, low: free < (await this.measured()).table + LEDGER_ROOM };
  }
  /** A save was refused for want of room: the upkeep deletes what it can, due or not. */
  protected short = false;
}
