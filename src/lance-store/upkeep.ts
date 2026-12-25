/** When the upkeep runs, and what it does then. */
import { folderBytes } from "../durable.ts";
import { tryLock } from "../ledger-lock.ts";
import { finishChanges } from "../deadline.ts";
import { operate, Operation, spent } from "../telemetry.ts";
import {
  KEEP_VERSIONS_MS,
  REPLACED,
  type Turn,
  compact,
  isConflict,
  pruneTable,
} from "./compact.ts";
import { LanceErasure } from "./erasure.ts";

export abstract class LanceUpkeep extends LanceErasure {
  // Defined by the subjects that build on this one.
  abstract suspect(error: unknown): Promise<boolean>;

  /**
   * Refresh indexes after a batch, and compact each table.
   */
  async optimize(): Promise<void> {
    return this.tendNow();
  }
  private tendAgain = false;
  protected tendTimer?: NodeJS.Timeout;
  /** The last upkeep lost a commit to a save. The next one runs alone. */
  private lostUpkeep = false;
  /** The next upkeep looks for replaced files. So does a program's first one. */
  private lookDue = true;
  protected lookTimer?: NodeJS.Timeout;

  /**
   * Starts a folder's upkeep beside its saves and searches when some is due. Nothing waits for it:
   * a program that stops leaves files no version names, which a later upkeep deletes.
   */
  upkeepSoon(): void {
    if (this.closed) return;
    this.tendAgain = true;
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
   * Looks for replaced files once those of now have waited long enough: with no more changes, no
   * other upkeep comes to delete them. Never keeps a process alive.
   */
  private lookLater(): void {
    if (this.closed || this.lookTimer) return;
    this.lookTimer = setTimeout(() => {
      this.lookTimer = undefined;
      this.lookDue = true;
      this.upkeepSoon();
    }, KEEP_VERSIONS_MS + 1000).unref();
  }

  /**
   * The tables whose replaced files take more than a quarter of what the table does, and can go.
   * A deletion also takes new rows into the indexes, so it waits for that much. Each with whether
   * its last version has been in place that long.
   */
  private async outgrown(): Promise<Map<string, boolean>> {
    const found = new Map<string, boolean>();
    for (const name of await this.tablesHeld()) {
      const t = (await this.table(name, "read"))!;
      const { versions, first, before } = await this.staying(
        name,
        t,
        Date.now() - KEEP_VERSIONS_MS,
      );
      const waits = first < (versions.at(-1)?.version ?? 0);
      const goes = versions.some(({ version, at }) => (waits ? at < before : version < first));
      if (!goes && !waits) continue;
      if (!((await folderBytes(this.folderOf(name))) > REPLACED * (await t.stats()).totalBytes))
        continue;
      if (goes) found.set(name, !waits);
      if (waits) this.lookLater();
    }
    return found;
  }

  /**
   * Deletes all that a table's last version replaced, once that one has been in place since
   * `cutoff`. `staying` keeps what was made within a second of it, which would never go when nothing
   * changes any more. The caller holds the step lock, so no save replaces that version meanwhile:
   * LanceDB always keeps the last.
   */
  private async pruneQuiet(name: string, cutoff: number): Promise<void> {
    const t = await this.table(name, "read");
    if (!t) return;
    const { versions, first } = await this.staying(name, t, cutoff);
    if (first === versions.at(-1)?.version) await pruneTable(t, cutoff);
  }

  /** Runs a folder's upkeep now, due or not, unless another program is at it. */
  private async tendNow(): Promise<void> {
    await this.commit();
    await this.idle();
    await this.tend(true);
    // Once more, alone, when a save won a conflict with it.
    if (this.lostUpkeep) await this.tend(true);
  }

  /** Ends the upkeep's waits for another program, and resolves once no upkeep is running. */
  async rest(): Promise<void> {
    this.resting.abort();
    await this.idle();
  }

  /** Looks again when the oldest removal has waited long enough. Never keeps a process alive. */
  tendLater(): void {
    if (this.closed || this.tendTimer) return;
    this.tendTimer = setTimeout(() => {
      this.tendTimer = undefined;
      this.upkeepSoon();
    }, KEEP_VERSIONS_MS + 1000).unref();
  }

  /**
   * One call of a folder's upkeep, when rows outside the text index are about to slow searches or
   * a removal is to be erased. It holds the upkeep lock, so one call runs per folder, and not the
   * step lock, so saves go on. LanceDB lets a save win a conflict; the call that lost runs again
   * under the step lock.
   */
  private async tend(now = false): Promise<void> {
    if (!(await this.ledger())) return;
    // Media that was sent and that no job came to name, here and in the folder's copy.
    await (await import("../parts.ts")).sweepParts(this.dir);
    this.copy?.forgetAhead();
    const behind = now ? await this.table(this.layout.rowsName, "read") : await this.behindIndex();
    const erasing = await this.eraseDue();
    const outgrown = this.lookDue ? await this.outgrown() : new Map<string, boolean>();
    this.lookDue = false;
    if (!behind && !erasing && !this.short && !outgrown.size) return;
    // `lock` and not `tryLock`: beside steady saves a try never finds the lock free. The step lock
    // is always the first of the two: a drop of tables holds it and waits for the upkeep's.
    let alone: { release(): Promise<void> } | undefined;
    const quiet = [...outgrown].filter(([, still]) => still).map(([name]) => name);
    if (this.lostUpkeep || this.untidy || quiet.length)
      try {
        alone = await this.stepLock();
      } catch {
        if (quiet.length) this.lookLater();
        if (this.lostUpkeep) return;
      }
    const held = tryLock(this.dir, "upkeep");
    // Another call does it, but may not look for replaced files.
    if (!held) {
      if (outgrown.size) this.lookLater();
      return alone?.release();
    }
    const turn: Turn = { held };
    this.worked.since = performance.now();
    try {
      const { rowsName } = this.layout;
      const cutoff = Date.now() - KEEP_VERSIONS_MS;
      const cache = await this.table("vectors", "read");
      if (alone && this.untidy) {
        const documents = await this.table(rowsName, "read");
        if (documents)
          await pruneTable(
            documents,
            (await this.staying(rowsName, documents, cutoff)).before,
            true,
          );
        if (cache)
          await pruneTable(cache, (await this.staying("vectors", cache, cutoff)).before, true);
        this.untidy = false;
      }
      if (alone) for (const name of quiet) await this.pruneQuiet(name, cutoff);
      // Only a call that lost to a save keeps the saves waiting for all of its work.
      if (alone && !this.lostUpkeep) {
        await alone.release();
        alone = undefined;
      }
      const t = behind ?? (this.short ? await this.table(rowsName, "read") : undefined);
      if (t) {
        this.usage = undefined;
        // An upkeep can write the whole table again. Without the room for that it only deletes.
        const low = (await this.disk())?.low;
        const { before } = await this.staying(rowsName, t, cutoff);
        if (low) await pruneTable(t, before);
        else {
          for (const column of await this.vectorsDue(t))
            await t.createIndex(column, { config: this.vectorIndex(), replace: true });
          await compact(t, this.folderOf(rowsName), before);
        }
        const cached = cache && (await this.staying("vectors", cache, cutoff)).before;
        if (cache && low) await pruneTable(cache, cached!);
        else if (cache) await compact(cache, this.folderOf("vectors"), cached!, !now);
        this.usage = undefined;
      }
      for (const [name, still] of outgrown) {
        if (still) continue;
        // The merge above deleted these.
        if (t && (name === rowsName || name === "vectors")) continue;
        const own = await this.table(name, "read");
        if (own) await pruneTable(own, (await this.staying(name, own, cutoff)).before);
      }
      // The copy takes the new files now, so that the files they replace can go.
      if ((t || outgrown.size) && this.copy?.savedInCopy) this.copy.soon();
      if (erasing) await this.eraseNow(turn, {}, alone);
      this.lostUpkeep = false;
    } catch (error) {
      // Whatever ended it, it may have left files that no version names.
      this.untidy = true;
      this.lookDue = true;
      if (!isConflict(error)) throw error;
      this.lostUpkeep = true;
      this.tendAgain = true;
    } finally {
      this.worked.ms = this.workedMs;
      this.worked.since = undefined;
      // What it replaced goes too, also when nothing changes any more.
      this.lookLater();
      turn.held?.release();
      await alone?.release();
    }
  }
}
