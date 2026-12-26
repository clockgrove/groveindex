/** Writes files again without what was removed, and deletes the old versions. */
import { type Held, lock, tryLock } from "../ledger-lock.ts";
import { endSignal } from "../deadline.ts";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { newest } from "../lance-files.ts";
import type { UpkeepWork } from "../telemetry.ts";
import { FRAGMENT_ROWS, type Turn, pruneTable } from "./compact.ts";
import { LanceSearch } from "./search.ts";
import { noted } from "./work.ts";

/** The files with removed rows that one step of a removal writes again. */
const REWRITE_FILES = 32;
/** One step of taking removed rows out of a table's files. */
type Rework = { files: string[] } | { index: string; column: string } | { settle: true };
/** How often the deletion of replaced files is tried again when a save comes between. */
const PRUNE_ROUNDS = 20;

export abstract class LanceRewrite extends LanceSearch {
  /** The upkeep in progress. */
  tending?: Promise<void>;

  /** Resolves once no upkeep is running. */
  async idle(): Promise<void> {
    while (this.tending) await this.tending;
  }

  protected readonly resting = new AbortController();

  /** The upkeep's waits for the step lock, which a drop of tables ends. */
  private readonly yielding = new Set<AbortController>();
  private quieting = 0;

  /**
   * The step lock for the upkeep, apart from any save of this store that holds it. A drop of tables
   * holds it and waits for the upkeep, so it ends this wait. The lock alone: finishing a reset is a
   * step's work, and it waits for the upkeep.
   */
  protected async stepLock(): Promise<{ release(): Promise<void> }> {
    const yields = new AbortController();
    if (this.quieting) yields.abort();
    this.yielding.add(yields);
    const ended = endSignal();
    try {
      const signal = AbortSignal.any([
        yields.signal,
        this.resting.signal,
        ...(ended ? [ended] : []),
      ]);
      return this.took(await this.waited("step", signal, "upkeep"));
    } finally {
      this.yielding.delete(yields);
    }
  }

  /**
   * Runs what closes and deletes tables with no upkeep at them: this store's has ended, and the
   * upkeep lock keeps another program's out.
   */
  protected async quiet<T>(work: () => Promise<T>): Promise<T> {
    this.quieting++;
    let turn: Held | undefined;
    try {
      for (const wait of this.yielding) wait.abort();
      await this.idle();
      turn = await lock(this.dir, "upkeep", { timeoutMs: this.lockTimeoutMs });
      return await work();
    } finally {
      turn?.release();
      this.quieting--;
    }
  }

  /**
   * The step lock for upkeep that needs the tables to itself. A program that holds both locks took
   * the step lock first, so when it is not free the upkeep's is given up and taken again after it.
   * `false` when another upkeep came between.
   */
  protected async alone(turn: Turn): Promise<{ release(): Promise<void> } | false> {
    const free = await this.tryHold("upkeep");
    if (free) return free;
    turn.held?.release();
    turn.held = undefined;
    const alone = await this.stepLock().catch((error) => {
      // A drop of tables or the program's end comes first. A caller that has gone is told.
      if (!endSignal()?.aborted && (this.quieting || this.resting.signal.aborted)) return undefined;
      throw error;
    });
    if (alone) turn.held = tryLock(this.dir, "upkeep");
    if (alone && turn.held) return alone;
    await alone?.release();
    this.tendLater();
    return false;
  }

  /** The fragments of a table with rows that are deleted but still in their file. */
  private async marked(name: string): Promise<string[]> {
    const files = await readdir(join(this.dir, `${name}.lance`, "_deletions")).catch(() => []);
    // A deletion file is named after the fragment whose rows it marks.
    return [...new Set(files.map((file) => file.split("-")[0]!))].filter((f) => /^\d+$/.test(f));
  }

  /**
   * The fragments with so few rows that one step of them fits in one, when there are more than a
   * step takes. Each save leaves one, and a search opens all. The upkeep merges them when enough
   * rows wait outside the indexes, but an erasure builds those again, and then none waits.
   */
  private async small(t: Lance.Table): Promise<string[]> {
    if ((await t.stats()).fragmentStats.numFragments <= REWRITE_FILES) return [];
    // A removal goes through on a full disk, so it writes no more there than it must.
    if ((await this.disk())?.low) return [];
    const rows = new Map<string, number>();
    for await (const batch of t.query().select(["_rowid"]))
      for (const { _rowid } of batch) {
        // The high half of a row id is its fragment.
        const file = String(BigInt(_rowid) >> 32n);
        rows.set(file, (rows.get(file) ?? 0) + 1);
      }
    const small = [...rows].filter(([, held]) => held <= FRAGMENT_ROWS / REWRITE_FILES);
    return small.length > REWRITE_FILES ? small.map(([file]) => file) : [];
  }

  /**
   * Takes what was deleted out of every table's files: writes the rows left in files with deleted
   * ones to new files, and builds the indexes again, which hold the words, vectors and names of
   * deleted rows too. The replaced files stay until `prune`.
   *
   * With `turn`, each step that writes rows again holds the step lock, as only such a step loses a
   * commit to a save. Building the indexes takes the longest, and saves go on beside it. Answers
   * false when another upkeep came between. Notes in `did` what it did.
   */
  protected async rewrite(turn?: Turn, did: UpkeepWork[] = []): Promise<false | void> {
    try {
      for (const table of await this.tablesHeld()) {
        const t = (await this.table(table, "read"))!;
        let yielded = false;
        await noted(did, { kind: "erasure", table, t }, async () => {
          const files = [...new Set([...(await this.marked(table)), ...(await this.small(t))])];
          const steps: Rework[] = [];
          for (let i = 0; i < files.length; i += REWRITE_FILES)
            steps.push({ files: files.slice(i, i + REWRITE_FILES) });
          for (const { name, columns } of await t.listIndices())
            steps.push({ index: name, column: columns[0]! });
          steps.push({ settle: true });
          for (const [i, step] of steps.entries()) {
            const held = turn && "files" in step ? await this.alone(turn) : undefined;
            if (held === false) {
              yielded = true;
              return i > 0;
            }
            try {
              await this.rework(t, step);
            } finally {
              await held?.release();
            }
          }
        });
        if (yielded) return false;
      }
    } finally {
      // Each step commits by itself, so one that fails leaves those before it in place.
      this.usage = undefined;
    }
  }

  private async rework(t: Lance.Table, step: Rework): Promise<void> {
    if ("files" in step) {
      // The high half of a row id is its file. Updating every row writes them to a new one.
      const where = step.files
        .map(BigInt)
        .map((file) => `(_rowid >= ${file << 32n} AND _rowid < ${(file + 1n) << 32n})`)
        .join(" OR ");
      const column = (await t.schema()).fields[0]!.name;
      if (!(await t.countRows(where))) return;
      await t.update({ where, valuesSql: { [column]: column } });
    } else if ("index" in step) {
      const empty = (await t.countRows()) === 0;
      if (empty) await t.dropIndex(step.index);
      else await t.createIndex(step.column, { config: this.indexOf(step.column), replace: true });
    } else {
      // A version records the change that made it, and a deletion's names what it deleted.
      await t.delete("false");
    }
  }

  /** As `pruneTable`, which also takes new rows into the indexes: their size is measured again. */
  private async pruned(t: Lance.Table, cutoff: number, alone: boolean) {
    try {
      return await pruneTable(t, cutoff, alone);
    } finally {
      this.usage = undefined;
    }
  }

  /**
   * Deletes the versions of a table that were replaced before `cutoff` and that no search reads.
   * With `alone`, the caller holds the step lock.
   */
  protected async pruneHeld(
    did: UpkeepWork[],
    name: string,
    cutoff: number,
    alone = false,
  ): Promise<void> {
    const t = await this.table(name, "read");
    if (!t) return;
    const staying = await this.staying(name, t, cutoff);
    await noted(did, { kind: "versions", table: name, t }, () =>
      this.pruned(t, alone ? staying.alone : staying.before, alone),
    );
  }

  /**
   * Deletes every table version replaced before `cutoff`, and the files only they used. Answers
   * whether every version from before `rewritten` is gone, and deletes nothing while one has to
   * stay. Where searches read what the copy holds, they move to a version from after it first.
   */
  protected async prune(turn: Turn, cutoff: number, rewritten: number): Promise<boolean> {
    for (let round = 0; round < PRUNE_ROUNDS; round++) {
      if (this.pins && !(await this.copy?.reach())) return false;
      // Every later search reads these versions or newer ones. This waits without the step lock,
      // which a search by example can need.
      await Promise.all(this.reads.keys());
      // Files no version names are deleted here, so no write may be in flight.
      const alone = await this.alone(turn);
      if (alone === false) return false;
      try {
        const cutoffs = new Map<string, { t: Lance.Table; at: number }>();
        let left = false;
        for (const name of await this.tablesHeld()) {
          const t = (await this.table(name, "read"))!;
          const { versions, alone: at } = await this.staying(name, t, cutoff);
          // The rewrite's last version, or a later one: those before it can hold what was removed.
          const clean = versions.findLast((v) => v.at <= rewritten)?.version ?? 0;
          left ||= versions.some((v) => v.version < clean && v.at >= at);
          cutoffs.set(name, { t, at });
        }
        if (left) continue;
        for (const [table, { t, at }] of cutoffs)
          await noted(turn.did, { kind: "versions", table, t }, () => this.pruned(t, at, true));
        return true;
      } finally {
        await alone.release();
      }
    }
    return false;
  }
}
