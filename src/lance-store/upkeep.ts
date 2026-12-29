/** When the upkeep runs, and what it does then. */
import { folderBytes } from "../durable.ts";
import { tryLock } from "../ledger-lock.ts";
import { endSignal, finishChanges } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import { failureOf, operate, Operation, spent, type UpkeepWork } from "../telemetry.ts";
import type * as Lance from "@lancedb/lancedb";
import {
  FRAGMENT_ROWS,
  KEEP_VERSIONS_MS,
  LOOKUP_ROWS,
  REPLACED,
  type Turn,
  compact,
  isConflict,
  mergeFiles,
  slowsLookups,
} from "./compact.ts";
import { LanceErasure } from "./erasure.ts";
import { buildIndex } from "./build-vector.ts";
import { noted } from "./work.ts";

/** What one upkeep did, and how long it worked, when it had something to do. Its waits do not count. */
interface Took {
  seconds?: number;
  waiting?: Promise<unknown>[];
  did: UpkeepWork[];
}

/** The least time between two looks for replaced files when some wait for a reader or for more changes. */
const LOOK_GAP_MS = 30_000;

/**
 * After a save that was refused for want of room, the deletion comes first when no more rows than
 * this wait outside the indexes. Saves wait while it takes them in, for seconds in a large index.
 */
const FEW_ROWS = 64;

/** How often a first upkeep takes a table's rows in beside the saves when a save wins each time. */
const BESIDE_TRIES = 3;

/** A longer wait would overflow the timer, which then ends at once. An early look sets the next. */
const untilLook = (at: number) => Math.min(Math.max(0, at - Date.now()) + 1000, 2 ** 31 - 1);

export abstract class LanceUpkeep extends LanceErasure {
  // Defined by the subjects that build on this one.
  abstract suspect(error: unknown): Promise<boolean>;

  /**
   * Refresh indexes after a batch, and compact each table.
   */
  async optimize(): Promise<void> {
    return this.tendNow();
  }
  protected tendTimer?: NodeJS.Timeout;
  private tendAt = 0;
  /** The last upkeep lost a commit to a save. The next one cleans up under the step lock. */
  private lostUpkeep = false;
  /** The next upkeep looks for replaced files. So does a program's first one. */
  private lookDue = true;
  protected lookTimer?: NodeJS.Timeout;
  /** An upkeep that had to run alone did not get the step lock. The next one runs, due or not. */
  private putOff = false;

  /** No upkeep of this program has yet deleted what an earlier program left. */
  private starting = true;

  /**
   * Starts a folder's upkeep beside its saves and searches when some is due. Nothing waits for it:
   * a program that stops leaves files no version names, which a later upkeep deletes.
   */
  upkeepSoon(): void {
    if (this.closed) return;
    this.tendAgain = true;
    // A patch between erasure steps must not take the upkeep lock from the
    // erasure while it yields the step lock. Run its request when erasure ends.
    if (this.erasing) {
      // The folder is active. Recheck file pressure and index coverage on
      // release, and leave the quiet-table inspection for the next look.
      this.lookDue = false;
      this.lookLater();
      return;
    }
    // It outlives the call that found it due.
    this.tending ??= finishChanges(() =>
      // Nor does what it does count as that call's.
      operate(new Operation(), async () => {
        try {
          while (this.tendAgain && !this.closed) {
            this.tendAgain = false;
            await this.tend();
          }
        } catch (error) {
          // What is left to do is still due at the next look.
          void this.suspect(error);
        } finally {
          this.tending = undefined;
        }
      }),
    );
  }

  /** When the upkeep that runs began its work, and how long those before it worked together. */
  private readonly worked = { since: undefined as number | undefined, ms: 0 };
  private get workedMs(): number {
    const { since, ms } = this.worked;
    return ms + (since === undefined ? 0 : performance.now() - since);
  }

  /** Runs a save, and notes in its operation how long this program's upkeep worked beside it. */
  async beside<T>(save: () => Promise<T>): Promise<T> {
    const before = this.workedMs;
    try {
      return await save();
    } finally {
      const ms = this.workedMs - before;
      if (ms > 0) spent("upkeep", performance.now() - ms);
    }
  }

  /** After a write to a folder: what it gathered is committed, and the upkeep starts if due. */
  async tendWhenDue(): Promise<void> {
    await this.commit();
    this.upkeepSoon();
    this.lookLater();
  }

  /**
   * Looks for replaced files at `at`, or before it when an earlier look is set: with no more
   * changes, no other upkeep comes to delete them. Never keeps a process alive.
   */
  protected lookLater(at = Date.now() + KEEP_VERSIONS_MS): void {
    if (this.closed || (this.lookTimer && this.lookAt <= at)) return;
    clearTimeout(this.lookTimer);
    this.lookAt = at;
    this.lookTimer = setTimeout(() => {
      this.lookTimer = undefined;
      this.lookDue = true;
      this.upkeepSoon();
    }, untilLook(at)).unref();
  }
  private lookAt = 0;

  /**
   * The tables with files that were replaced long enough ago and that nothing reads. A deletion
   * also takes new rows into the indexes, which writes those again. So while a table changes, its
   * files wait until its folder takes a quarter more than what is in use. Sets the next look for
   * when the first of the others can go.
   */
  private async outgrown() {
    let quiet = false;
    const found: string[] = [];
    for (const name of await this.tablesHeld()) {
      const t = (await this.table(name, "read"))!;
      const now = Date.now();
      const { versions, first, before, alone } = await this.staying(
        name,
        t,
        now - KEEP_VERSIONS_MS,
      );
      // The clock was set back after these were made. They go in an upkeep that runs alone.
      const backdated = versions.some((v) => v.version < first && v.at >= before && v.at < alone);
      if (backdated) this.untidy = true;
      const goes = backdated || versions.some(({ at }) => at < before);
      const quietAt = (versions.at(-1)?.at ?? 0) + KEEP_VERSIONS_MS;
      if (name === this.layout.rowsName && quietAt <= now) quiet = true;
      if (
        goes &&
        (quietAt <= now ||
          (await folderBytes(this.folderOf(name))) > REPLACED * (await t.stats()).totalBytes)
      )
        found.push(name);
      // The version that replaced the first of those that stay.
      const next = versions.find(({ version }) => version > first);
      if (!next) continue;
      const ready = next.at + KEEP_VERSIONS_MS;
      const due = goes || ready <= now ? Math.max(ready, now + LOOK_GAP_MS) : ready;
      this.lookLater(quietAt > now ? Math.min(due, quietAt) : due);
    }
    return { found, quiet };
  }

  /** Whether this program has looked for vectors that others left outside the cache's indexes. */
  private cacheSeen = false;

  /** The vector cache when the rows outside its indexes are about to slow lookups. */
  private async behindCache(): Promise<Lance.Table | undefined> {
    const added = this.cacheAdded;
    if (this.cacheSeen && added <= LOOKUP_ROWS) return undefined;
    const t = await this.table("vectors", "read");
    const [index] = t ? await t.listIndices() : [];
    const stats = index && (await t!.indexStats(index.name));
    if (stats && slowsLookups(stats)) return t;
    this.cacheSeen = true;
    this.cacheAdded -= added;
    return undefined;
  }

  /** Whether more rows of any table wait outside an index than a save in between would bring. */
  private async outsideIndexes(): Promise<boolean> {
    for (const name of await this.tablesHeld()) if (await this.manyOutside(name)) return true;
    return false;
  }

  /** As `outsideIndexes`, of one table. */
  private async manyOutside(name: string): Promise<boolean> {
    const t = (await this.table(name, "read"))!;
    for (const index of await t.listIndices())
      if (((await t.indexStats(index.name))?.numUnindexedRows ?? 0) > FEW_ROWS) return true;
    return false;
  }

  /** A caller can release the step lock to embed between its read and its commit. */
  private readonly saves = new Set<Promise<unknown>>();

  async savingStep<T>(step: Promise<T>): Promise<T> {
    this.saves.add(step);
    try {
      return await step;
    } finally {
      this.saves.delete(step);
    }
  }

  /** Runs a folder's upkeep now, due or not, unless another program is at it. */
  private async tendNow(): Promise<void> {
    await this.commit();
    await this.idle();
    let waiting = await this.tend(true);
    // Once more, when a save won a conflict with it.
    if (!waiting && this.lostUpkeep) waiting = await this.tend(true);
    if (waiting) {
      // Both locks are free. Only wait for the steps present at cleanup,
      // then replan against the tables they left, even if a save failed.
      await Promise.allSettled(waiting);
      await this.idle();
      await this.tend(true);
    }
  }

  /** Ends the upkeep's waits for another program, and resolves once no upkeep is running. */
  async rest(): Promise<void> {
    this.resting.abort();
    await this.idle();
  }

  /** Looks again when the oldest removal has waited long enough. Never keeps a process alive. */
  tendLater(at = Date.now() + KEEP_VERSIONS_MS): void {
    if (this.closed || (this.tendTimer && this.tendAt <= at)) return;
    clearTimeout(this.tendTimer);
    this.tendAt = at;
    this.tendTimer = setTimeout(() => {
      this.tendTimer = undefined;
      this.upkeepSoon();
    }, untilLook(at)).unref();
  }

  /**
   * The upkeep lock serializes work on a folder. File moves take the step lock too,
   * handing it back between updates. Index builds can run alongside saves.
   */
  private async tend(now = false) {
    const over = this.onBeside?.("upkeep");
    const took: Took = { did: [] };
    try {
      await this.tendOnce(now, took);
      return took.waiting;
    } finally {
      this.tended(performance.now() - (took.seconds ?? 0) * 1000, took.did);
      over?.(took.seconds);
    }
  }

  /** As `tend`. Notes in `took` what it did. */
  private async tendOnce(now: boolean, took: Took): Promise<void> {
    if (!(await this.ledger())) return;
    // Media that was sent and that no job came to name, here and in the folder's copy.
    await (await import("../parts.ts")).sweepParts(this.dir);
    this.copy?.forgetAhead();
    const documents = await this.table(this.layout.rowsName, "read");
    const behind = now ? documents : await this.behindIndex();
    const { found: outgrown, quiet } = this.lookDue
      ? await this.outgrown()
      : { found: [], quiet: false };
    let arrange = !!documents && !behind && (await this.crowded(documents, quiet));
    let uncovered = await this.behindCache();
    // A folder from an earlier release may have a single oversized fragment and
    // fully current indexes. Check at a scheduled look, never on every save.
    if (this.lookDue) {
      const large = async (name: string) => {
        const t = await this.table(name, "read");
        return t && (await t.stats()).fragmentStats.lengths.max > FRAGMENT_ROWS ? t : undefined;
      };
      arrange ||= !!(await large(this.layout.rowsName));
      uncovered ??= await large("vectors");
    }
    const erasing = await this.eraseDue();
    this.lookDue = false;
    const maintenance =
      behind || uncovered || erasing || this.short || outgrown.length || this.putOff;
    if (!arrange && !maintenance) return;
    // File pressure alone must not force an early index build. When cleanup is due,
    // bring the indexes up to date beside saves before deleting unreferenced files.
    const first =
      maintenance &&
      this.starting &&
      !this.lostUpkeep &&
      (!this.short || (await this.outsideIndexes()));
    // The disk check can outlast the server's stop window. Never reopen locks after close.
    if (this.closed) return;
    let arranged = false;
    if (first) {
      const held = tryLock(this.dir, "upkeep");
      if (!held) return this.leaveLook(outgrown, arrange);
      const turn: Turn = { held, did: took.did };
      let indexed = false;
      await this.atWork(turn, took, async () => {
        // On a new table, pack the initial batches before the first index takes
        // them in. Moving a freshly indexed prefix while later batches arrive
        // counts that prefix twice in Lance's text statistics until refresh.
        if (!now && behind && !erasing && !(await this.disk())?.low) {
          if ((await this.textStats(behind))?.numIndexedRows === 0) {
            if (!(await this.moves(turn, this.layout.rowsName, behind))) return;
            arranged = true;
          }
        }
        // Keep the initial index pass first in the report. Each preparatory
        // move retains its own start time, including when indexing fails.
        turn.did = [];
        try {
          indexed = await this.indexFirst(turn);
        } finally {
          took.did.unshift(...turn.did);
        }
      });
      if (!indexed || !turn.held || this.closed) return;
    }
    // `lock` and not `tryLock`: beside steady saves a try never finds the lock free. The step lock
    // is always the first of the two: a drop of tables holds it and waits for the upkeep's.
    let alone: { release(): Promise<void> } | undefined;
    if (this.lostUpkeep || (this.untidy && maintenance))
      try {
        alone = await this.stepLock();
      } catch (error) {
        // What a lost upkeep left goes with the next one that runs, so none runs without the lock.
        this.putOff = true;
        this.lookLater(Date.now() + LOOK_GAP_MS);
        // A long save has it, or a drop of tables or the program's end comes first. A caller that
        // has gone is told, and so is one whose lock file cannot be used.
        const waits =
          (error instanceof GroveIndexError && error.code === "store_locked") ||
          (error instanceof Error && error.name === "AbortError");
        if (waits && !endSignal()?.aborted) return;
        throw error;
      }
    if (this.closed) return alone?.release();
    const held = tryLock(this.dir, "upkeep");
    if (!held) {
      this.leaveLook(outgrown, arrange);
      if (first) {
        // Its deletion is still to come, though no row may wait any more that makes one due.
        this.putOff = true;
        this.lookLater(Date.now() + LOOK_GAP_MS);
      }
      return alone?.release();
    }
    const turn: Turn = { held, did: took.did };

    const work = async () => {
      const { rowsName } = this.layout;
      const cutoff = Date.now() - KEEP_VERSIONS_MS;
      const cache = await this.table("vectors", "read");
      if (alone && this.untidy) {
        // Consume only this request. A save can request another sweep between tables.
        this.untidy = false;
        for (const name of await this.tablesHeld()) {
          // Never wait for the step lock while holding upkeep. A reset takes them
          // in the other order, and a waiting save owns the next turn.
          if (!alone) {
            const next = await this.alone(turn);
            if (!next) {
              this.untidy = true;
              this.putOff = true;
              this.lookLater(Date.now() + LOOK_GAP_MS);
              return;
            }
            alone = next;
          }
          if ((await this.pruneHeld(turn, name, cutoff, true)) === false) {
            this.untidy = true;
            return;
          }
          await alone.release();
          alone = undefined;
        }
        this.starting = false;
        if (now && this.lostUpkeep && this.saves.size) {
          took.waiting = [...this.saves];
          this.lostUpkeep = false;
          return;
        }
      }
      this.putOff = false;
      // File moves and explicit compaction take their own locks.
      await alone?.release();
      alone = undefined;
      if (erasing) {
        await this.eraseNow(turn);
        if (!turn.held) return;
      }
      const t = behind ?? (this.short || arrange ? documents : undefined);
      if (t || uncovered) this.usage = undefined;
      // An upkeep can write the whole table again. Without the room for that it only deletes.
      const low = (t || uncovered) && (await this.disk())?.low;
      if (t) {
        try {
          if (low) {
            if ((await this.pruneHeld(turn, rowsName, cutoff)) === false) return;
          } else {
            if (now) {
              if (!(await this.splitLarge(turn, rowsName, t))) return;
            } else if (!arranged && !(await this.moves(turn, rowsName, t))) return;
            for (const column of await this.vectorsDue(t)) {
              const inProcess = () =>
                t.createIndex(column, { config: this.vectorIndex(), replace: true });
              await noted(turn.did, { kind: "indexes", table: rowsName, t, column }, () =>
                now ? inProcess() : buildIndex(this.dir, rowsName, { column }, inProcess),
              );
            }
            if (now) {
              const exclusive = await this.alone(turn);
              if (!exclusive) return;
              try {
                const { before } = await this.staying(rowsName, t, cutoff);
                const done = await noted(turn.did, { kind: "merge", table: rowsName, t }, () =>
                  mergeFiles(t, before),
                );
                if (done === false) return;
              } finally {
                await exclusive.release();
              }
            } else {
              if ((await this.behindIndex()) && (await this.refresh(turn, rowsName, t)) === false)
                return;
              if (
                outgrown.includes(rowsName) &&
                (await this.pruneHeld(turn, rowsName, cutoff)) === false
              )
                return;
            }
          }
        } finally {
          // One that fails can have replaced indexes before.
          this.usage = undefined;
        }
      }
      if (cache && (behind || uncovered || this.short)) {
        if (low) {
          if ((await this.pruneHeld(turn, "vectors", cutoff)) === false) return;
        } else {
          if (!(await this.splitLarge(turn, "vectors", cache))) return;
          const { before } = await this.staying("vectors", cache, cutoff);
          const done = await noted(turn.did, { kind: "merge", table: "vectors", t: cache }, () =>
            compact(cache, this.folderOf("vectors"), before, !now),
          );
          if (done === false) return;
        }
      }
      // The work above deleted those of the documents table.
      for (const name of outgrown)
        if ((!t || name !== rowsName) && (await this.pruneHeld(turn, name, cutoff)) === false)
          return;
      // The copy takes the new files now, so that the files they replace can go.
      if ((t || uncovered || outgrown.length) && this.copy?.savedInCopy) this.copy.soon();
      this.lostUpkeep = false;
    };
    try {
      await this.atWork(turn, took, work);
    } catch (error) {
      // Whatever ended it, it may have left files that no version names.
      this.untidy = true;
      this.lookDue = true;
      this.lookLater(Date.now() + LOOK_GAP_MS);
      // A locked document move cannot lose to a save. Leave a failed one for a later look.
      if (!isConflict(error) || (!now && turn.did.at(-1)?.table === this.layout.rowsName))
        throw error;
      const repeated = this.lostUpkeep;

      this.lostUpkeep = true;
      // A retry can now lose another merge. Avoid spinning on a busy table.
      if (repeated) {
        this.putOff = true;
        this.lookLater(Date.now() + LOOK_GAP_MS);
      } else this.tendAgain = true;
    } finally {
      await alone?.release();
    }
  }

  /**
   * Takes the rows that wait into the indexes of every table, beside the saves. Where that loses to
   * a save and many rows still wait, or they cannot be counted, it is done again, also beside the
   * saves. A table where it fails, or loses each time, keeps no other from its turn, and does not
   * end the upkeep: the deletion under the step lock comes next. It clears what the failure left,
   * makes room on a full disk, and does the same work again. If it fails too, its error is the
   * upkeep's. A vectorless batch that could not be advanced is left for a later
   * look instead, before the locked sweep.
   */
  private async indexFirst(turn: Turn): Promise<boolean> {
    const cutoff = Date.now() - KEEP_VERSIONS_MS;
    for (const name of await this.tablesHeld())
      for (let tries = 1; ; tries++)
        try {
          if ((await this.pruneHeld(turn, name, cutoff)) === false) return false;
          break;
        } catch (error) {
          // The log's entry for it says that it failed.
          if (!isConflict(error) || tries === BESIDE_TRIES) break;
          if (!(await this.manyLeft(turn.did, name))) break;
        }
    return true;
  }

  /**
   * As `manyOutside`, after a lost commit. Rows that cannot be counted may be many, so they are not
   * left to the hold of the step lock. The log is told why they could not.
   */
  private async manyLeft(did: UpkeepWork[], table: string): Promise<boolean> {
    const began = performance.now();
    try {
      return await this.manyOutside(table);
    } catch (error) {
      const ms = performance.now() - began;
      did.push({ kind: "indexes", table, ms, failed: true, failure: failureOf(error) });
      return true;
    }
  }

  /** Another program's upkeep is at work, which may not look for replaced files. */
  private leaveLook(outgrown: string[], arrange: boolean): void {
    if (arrange || outgrown.length) this.lookLater(Date.now() + LOOK_GAP_MS);
  }

  /** Runs and times the work of an upkeep that holds the upkeep lock, and lets go of that lock. */
  private async atWork(turn: Turn, took: Took, work: () => Promise<void>): Promise<void> {
    const began = performance.now();
    this.worked.since = began;
    try {
      await work();
    } finally {
      took.seconds = (took.seconds ?? 0) + (performance.now() - began) / 1000;
      this.worked.ms = this.workedMs;
      this.worked.since = undefined;
      // What it replaced goes too, also when nothing changes any more.
      this.lookLater();
      turn.held?.release();
    }
  }
}
