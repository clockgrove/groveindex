/** Which version of each table a read sees, where the folder has a copy in a bucket. */
import type { CopySettings, FolderCopy } from "../folder-copy.ts";
import { isServed } from "../ledger-lock.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { PUBLISHED } from "../index-format.ts";
import { LanceFolder } from "./folder.ts";

/** How often a program looks whether a server publishes its folder. */
const OTHERS_MS = 1_000;
/** What a small file holds, or nothing when it is gone. */
const textOf = (path: string) => {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

export abstract class LanceShown extends LanceFolder {
  /** Has this program publish the folder's copy in a bucket. */
  async publishTo(settings: CopySettings): Promise<void> {
    const { FolderCopy } = await import("../folder-copy.ts");
    // A copy that is damaged itself does not end the start: `warm` then says so.
    const ledger = await (this.unproven ? this.bare() : this.ledger(true));
    this.copy = await FolderCopy.open(
      this.dir,
      ledger,
      settings,
      (versions) => this.show(versions),
      () => this.onBeside?.("copy") ?? (() => {}),
    );
  }

  /** States the version of each table that the folder's copy holds. */
  private show(versions: Map<string, number>) {
    this.pins = versions;
  }

  /** Whether the callers' reads see only what the folder's copy holds. */
  get showsCopy(): boolean {
    return this.pins !== undefined;
  }

  /** Runs a search or another read of a caller, which sees what the folder's copy holds. */
  published<T>(work: () => Promise<T>): Promise<T> {
    // One that was switched away from shows what it did, until the other has its place.
    if (!this.copy && !this.retired) this.showOthers();
    if (!this.pins) return work();
    const read = this.showing.run(true, work);
    const over = read.then(
      () => {},
      () => {},
    );
    this.reads.set(over, new Map(this.pins));
    void over.then(() => this.reads.delete(over));
    return read;
  }

  /**
   * On a folder that a server publishes, where a second one takes over by itself: a search shows
   * what that server has published, as it was within the last second. What one left that no longer
   * runs does not count.
   */
  private showOthers() {
    const now = performance.now();
    if (now - this.lookedAt < OTHERS_MS) return;
    this.lookedAt = now;
    const file = join(this.dir, PUBLISHED);
    const said = existsSync(file) && isServed(this.dir) ? textOf(file) : undefined;
    this.pins = said === undefined ? undefined : new Map(JSON.parse(said));
  }
  private lookedAt = Number.NEGATIVE_INFINITY;

  /** The reads of callers that are running and see what the folder's copy holds, each with what it held as they began. */
  protected readonly reads = new Map<Promise<void>, Map<string, number>>();

  /** The table at the version the copy holds, or nothing when the copy does not hold it. */
  protected async shownTable(name: string): Promise<Lance.Table | undefined> {
    if (!this.pins!.has(name)) return undefined;
    let held = this.shown.get(name);
    if (!held) {
      const t = await (await this.connection()).openTable(name);
      held = this.shown.get(name);
      if (held) t.close();
      else {
        held = { t, moving: Promise.resolve() };
        this.shown.set(name, held);
      }
    }
    const own = held;
    // One move at a time, each to the version that holds then.
    own.moving = own.moving.then(async () => {
      const version = this.pins?.get(name);
      if (version === undefined || own.version === version) return;
      await own.t.checkout(version);
      own.version = version;
    });
    const moved = own.moving;
    own.moving = moved.catch(() => {});
    await moved;
    return own.t;
  }

  /**
   * The versions of a table, the oldest first, and the first of those that stay: the one in place
   * at `cutoff`, which was replaced later, or an older one that searches read. LanceDB itself goes
   * by when a version was made, not by when it was replaced: it is to delete those from before
   * `before`. A caller that holds the step lock gives it `alone` instead.
   */
  protected async staying(name: string, t: Lance.Table, cutoff: number) {
    // Before the versions are listed: a search that begins later reads these or newer ones. Of a
    // table that the copy does not hold yet, every version stays.
    const read = this.pins ? [this.pins.get(name) ?? 0] : [];
    for (const held of this.reads.values()) read.push(...[held.get(name) ?? []].flat());
    const versions = (await t.listVersions())
      .map(({ version, timestamp }) => ({ version, at: timestamp.getTime() }))
      .sort((a, b) => a.version - b.version);
    const inPlace = versions.findLast(({ at }) => at <= cutoff)?.version ?? 0;
    const first = Math.min(inPlace, ...read);
    // The clock may have been set back between two versions. LanceDB deletes those made before this
    // time, and keeps one made at it.
    const kept = versions.filter(({ version }) => version >= first);
    // A folder can have more versions than a call takes arguments.
    const before = Math.max(
      0,
      kept.reduce((least, { at }) => Math.min(least, at), Number.POSITIVE_INFINITY),
    );
    // Where only the newest version stays, an older one can have a later date. LanceDB always keeps
    // the newest, so every date may go, as long as no save commits a newer one meanwhile.
    const alone =
      kept.length === 1 ? versions.reduce((most, { at }) => Math.max(most, at), 0) + 1 : before;
    return { versions, first, before, alone };
  }
}
