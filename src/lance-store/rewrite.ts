/** Writes files again without what was removed, and deletes the old versions. */
import { type Held, lock, tryLock } from "../ledger-lock.ts";
import { endSignal } from "../deadline.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { type Fragment, manifestFiles, newest } from "../lance-files.ts";
import type { UpkeepWork } from "../telemetry.ts";
import { FRAGMENT_ROWS, type Turn, pruneTable } from "./compact.ts";
import type { Removal } from "../removal.ts";
import { updateIndexes } from "./indexes.ts";
import { buildIndex } from "./build-vector.ts";
import { LanceSearch } from "./search.ts";
import { noted } from "./work.ts";

type Snapshot = { records: Removal[]; manifest: string | undefined };

type Rework =
  { files: string } | { index: string; refresh?: boolean; fallback?: boolean } | { settle: true };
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
   * holds it and waits for the upkeep, so it ends this wait.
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
      return this.took(await this.waited("step", signal, "upkeep"), "waiting");
    } finally {
      this.yielding.delete(yields);
    }
  }

  /**
   * Runs what closes and deletes tables with no upkeep at them: this store's has ended, and the
   * upkeep lock keeps another program's out.
   */
  protected async quiet<T>(work: () => Promise<T>, upkeep?: Held | "waiting"): Promise<T> {
    // Recovery during upkeep cannot wait for itself. It may already have both locks.
    if (upkeep && upkeep !== "waiting") return work();
    this.quieting++;
    let turn: Held | undefined;
    try {
      for (const wait of this.yielding) wait.abort();
      if (!upkeep) await this.idle();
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
    const free = await this.tryHold("upkeep", turn.held);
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

  /** Physical lengths include deleted tails, which a scan of live row ids cannot see. */
  private async fragments(table: string, manifest?: string) {
    const folder = this.folderOf(table);
    const version = manifest ?? (await newest(folder));
    if (!version) throw new Error("Missing table manifest");
    const fragments: Fragment[] = [];
    manifestFiles(await readFile(join(folder, "_versions", version)), fragments);
    return fragments;
  }

  /** A merge cannot take a source larger than its budget. Split it under the same
   * lock and coverage rules as an erasure, even on a folder from an older server. */
  protected async splitLarge(turn: Turn, table: string, t: Lance.Table) {
    if ((await t.stats()).fragmentStats.lengths.max <= FRAGMENT_ROWS) return true;
    return this.ranges(turn, table, t, []);
  }

  protected async rewrite(
    turn: Turn,
    removals: Removal[],
    snapshot: Snapshot,
  ): Promise<false | void> {
    try {
      for (const table of await this.tablesHeld()) {
        const t = (await this.table(table, "read"))!;
        let completed = false;
        await noted(turn.did, { kind: "erasure", table, t }, async () => {
          completed = await this.ranges(turn, table, t, removals, snapshot);
          return completed;
        });
        if (!completed) return false;
      }
    } finally {
      this.usage = undefined;
    }
  }

  private async ranges(
    turn: Turn,
    table: string,
    t: Lance.Table,
    removals: Removal[],
    snapshot?: Snapshot,
  ): Promise<boolean> {
    const erasing = removals.length > 0;
    const selected = new Set(removals.flatMap((r) => r.fragments?.[table] ?? []));
    // Old ledgers did not record fragment ids. Only live deletion files matter.
    const legacy = removals.some((r) => !r.fragments);
    const fragments = await this.fragments(
      table,
      table === this.layout.rowsName ? snapshot?.manifest : undefined,
    );
    // A merge can replace a source between goodbye and the delete. Lance assigns
    // new ids to its outputs. A later patch may mark that same output too: when only
    // patches are due, skip it if they account for every deleted row.
    const missing = new Set(selected);
    for (const { id } of fragments) missing.delete(id);
    if (missing.size) {
      let first = Infinity;
      for (const id of missing) first = Math.min(first, id);
      // Counting tells apart the files of patches alone. After a removal, every later file goes.
      let removed = Infinity;
      for (const { patch, fragments } of removals)
        if (!patch)
          for (const id of fragments?.[table] ?? [])
            if (missing.has(id)) removed = Math.min(removed, id);
      const patches = new Map<number, number>();
      for (const record of snapshot?.records ?? []) {
        if (!record.patchRows || record.rewrittenAt) continue;
        for (const [i, id] of (record.fragments?.[table] ?? []).entries())
          patches.set(id, (patches.get(id) ?? 0) + record.patchRows[i]!);
      }
      for (const { id, deleted } of fragments)
        if (deleted && (id > removed || (id > first && deleted !== patches.get(id))))
          selected.add(id);
    }
    const ranges: { where: string; rows: number }[] = [];
    for (const { id, rows, deleted } of fragments) {
      if (rows <= FRAGMENT_ROWS && !(deleted && (legacy || selected.has(id)))) continue;
      const base = BigInt(id) << 32n;
      for (let offset = 0; offset < rows; offset += FRAGMENT_ROWS) {
        const start = base + BigInt(offset);
        ranges.push({
          where: `_rowid >= ${start} AND _rowid < ${start + BigInt(FRAGMENT_ROWS)}`,
          rows: Math.min(rows - offset, FRAGMENT_ROWS),
        });
      }
    }
    const locked = async (step: Rework) => {
      const held = await this.alone(turn);
      if (!held) return false;
      try {
        await this.rework(t, step);
        return true;
      } finally {
        await held.release();
      }
    };
    // A restart may find the preceding range committed but its indexes unfinished.
    if (ranges.length) {
      for (const { name } of await t.listIndices()) {
        if (((await t.indexStats(name))?.numUnindexedRows ?? 0) + ranges[0]!.rows > FRAGMENT_ROWS) {
          await this.rework(t, { index: table, fallback: !erasing, refresh: true });
          break;
        }
      }
    }
    for (const [i, { where: files }] of ranges.entries()) {
      if (!(await locked({ files }))) return false;
      // Splitting keeps every live row. Only erasure has to replace the
      // indexes after the last range to expunge entries for removed rows.
      await this.rework(t, {
        index: table,
        fallback: !erasing,
        refresh: !erasing || i + 1 < ranges.length,
      });
    }
    // Fully deleted fragments disappear immediately, but their index entries remain.
    if (erasing && !ranges.length) await this.rework(t, { index: table });
    // A version's transaction may contain the predicate that named a deleted document.
    return !erasing || locked({ settle: true });
  }

  private async rework(t: Lance.Table, step: Rework): Promise<void> {
    if ("files" in step) {
      const column = (await t.schema()).fields[0]!.name;
      await t.update({ where: step.files, valuesSql: { [column]: column } });
    } else if ("index" in step) {
      const indices = await t.listIndices();
      if (!indices.length) return;
      if (!(await t.countRows())) {
        for (const { name } of indices) await t.dropIndex(name);
      } else
        await buildIndex(
          this.dir,
          step.index,
          { refresh: !!step.refresh },
          step.fallback
            ? () => updateIndexes(this.m.lancedb, t, step.refresh ? "--refresh" : undefined)
            : undefined,
        );
    } else await t.delete("false");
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
