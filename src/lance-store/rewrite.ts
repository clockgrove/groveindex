/** Writes files again without what was removed, and deletes the old versions. */
import { type Held, lock, tryLock } from "../ledger-lock.ts";
import { endSignal } from "../deadline.ts";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type * as Lance from "@lancedb/lancedb";
import { type Fragment, manifestFiles, newest } from "../lance-files.ts";
import { FRAGMENT_ROWS, type Turn, isConflict, pastNoVectors, pruneTable } from "./compact.ts";
import type { Removal } from "../removal.ts";
import { updateIndexes, waitingLimit } from "./indexes.ts";
import { buildIndex } from "./build-vector.ts";
import { LanceSearch } from "./search.ts";
import { noted } from "./work.ts";

const live = (f: Fragment) => (Number.isFinite(f.deleted) ? f.rows - f.deleted : f.rows);
const small = (f: Fragment) => f.rows <= FRAGMENT_ROWS && live(f) < FRAGMENT_ROWS / 2;
const base = (id: number) => BigInt(id) << 32n;
const range = (start: bigint, end: bigint) => `(_rowid >= ${start} AND _rowid < ${end})`;

/** Pack smallest first, then coalesce adjacent fragment ids in the update predicate. */
function pack(fragments: Fragment[]) {
  const ids: number[] = [];
  let rows = 0;
  const candidates = fragments.filter(small).sort((a, b) => live(a) - live(b));
  for (const f of candidates) {
    if (rows + live(f) > FRAGMENT_ROWS) break;
    rows += live(f);
    ids.push(f.id);
  }
  if (ids.length < 2) return;
  ids.sort((a, b) => a - b);
  const ranges: string[] = [];
  for (let i = 0; i < ids.length; i++) {
    const first = ids[i]!;
    while (ids[i + 1] === ids[i]! + 1) i++;
    ranges.push(range(base(first), base(ids[i]! + 1)));
  }
  return { files: ranges.join(" OR "), rows, candidates: candidates.length };
}

type Rework = { files: string } | { index: string; refresh?: boolean } | { settle: true };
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
  private async fragments(table: string) {
    const folder = this.folderOf(table);
    const version = await newest(folder);
    if (!version) throw new Error("Missing table manifest");
    const fragments: Fragment[] = [];
    manifestFiles(await readFile(join(folder, "_versions", version)), fragments);
    return fragments;
  }

  protected async crowded(t: Lance.Table, quiet: boolean) {
    const limit = quiet ? 1 : 64;
    if ((await t.stats()).fragmentStats.numFragments <= limit) return false;
    return (await this.fragments(this.layout.rowsName)).filter(small).length > limit;
  }

  protected async splitLarge(turn: Turn, table: string, t: Lance.Table) {
    if ((await t.stats()).fragmentStats.lengths.max <= FRAGMENT_ROWS) return true;
    return this.moves(turn, table, t, "split");
  }

  protected async rewrite(turn: Turn, removals: Removal[]): Promise<false | void> {
    try {
      for (const table of await this.tablesHeld()) {
        const t = (await this.table(table, "read"))!;
        if (!(await this.moves(turn, table, t, removals))) return false;
        // Even a file that disappeared on delete can have entries in every index.
        const replace = () =>
          noted(turn.did, { kind: "erasure", table, t }, () => this.rework(t, { index: table }));
        try {
          await replace();
        } catch (error) {
          // A save can win the index commit. Retry once beside saves, without
          // repeating file moves. The next sweep removes any uncommitted files.
          if (!isConflict(error)) throw error;
          this.untidy = true;
          await replace();
        }
        const held = await this.alone(turn);
        if (!held) return false;
        try {
          // A version's transaction may contain the predicate that named a deleted document.
          await noted(turn.did, { kind: "erasure", table, t }, () =>
            this.rework(t, { settle: true }),
          );
        } finally {
          await held.release();
        }
      }
    } finally {
      this.usage = undefined;
    }
  }

  protected async refresh(turn: Turn, table: string, t: Lance.Table) {
    return noted(turn.did, { kind: "indexes", table, t }, () =>
      pastNoVectors(
        t,
        0,
        () => this.rework(t, { index: table, refresh: true }),
        () => this.alone(turn),
      ),
    );
  }

  /** Replan after each handoff. A save can empty a source, or make another one small.
   * Offsets in a partially split file stay put until its last live row leaves. */
  protected async moves(
    turn: Turn,
    table: string,
    t: Lance.Table,
    mode: "merge" | "split" | Removal[] = "merge",
  ): Promise<boolean> {
    const erasing = Array.isArray(mode);
    const kind = erasing ? "erasure" : "merge";
    const selected = new Set<number>();
    let legacy = false;
    if (erasing) {
      for (const removal of mode) {
        if (!removal.exactFragments || !removal.fragments) legacy = true;
        else for (const id of removal.fragments[table] ?? []) selected.add(id);
      }
    }
    let offset = 0;
    let source: number | undefined;
    let mergesLeft: number | undefined;
    for (;;) {
      const held = await this.alone(turn);
      if (!held) return false;
      try {
        const fragments = await this.fragments(table);
        if (legacy) {
          // Older writers could compact a recorded source before deleting its rows.
          // Snapshot all files with deletions once, before more patches get a turn.
          for (const f of fragments) if (f.deleted) selected.add(f.id);
          legacy = false;
        }
        const file = fragments.find((f) => (erasing ? selected.has(f.id) : f.rows > FRAGMENT_ROWS));
        let move;
        if (file) {
          if (source !== file.id) offset = 0;
          source = file.id;
          const start = base(file.id);
          const files =
            live(file) <= FRAGMENT_ROWS
              ? range(start, base(file.id + 1))
              : range(start + BigInt(offset), start + BigInt(offset + FRAGMENT_ROWS));
          move = { files, rows: Math.min(live(file), FRAGMENT_ROWS), candidates: 0 };
        } else if (mode === "merge") move = pack(fragments);
        if (!move) return true;
        const { files, rows, candidates } = move;
        // Every merge removes at least one file. Allow one extra handoff for a save
        // in progress, then leave any more arrivals for the next pass.
        if (candidates) {
          mergesLeft ??= candidates;
          if (!mergesLeft) return true;
        }

        // Leave room for one full fragment beyond the usual allowance. Several small
        // moves can share an index build, even if one took us just over the allowance.
        let due = false;
        for (const { name } of await t.listIndices()) {
          const stats = await t.indexStats(name);
          if (stats && stats.numUnindexedRows + rows > waitingLimit(stats) + FRAGMENT_ROWS) {
            due = true;
            break;
          }
        }
        if (!due) {
          await noted(turn.did, { kind, table, t }, async () => {
            await this.rework(t, { files });
            return true;
          });
          if (candidates && mergesLeft) mergesLeft--;
          offset += FRAGMENT_ROWS;
          continue;
        }
      } finally {
        await held.release();
      }
      if ((await this.refresh(turn, table, t)) === false) return false;
    }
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
        await buildIndex(this.dir, step.index, { refresh: !!step.refresh }, () =>
          updateIndexes(this.m.lancedb, t, step.refresh ? "--refresh" : undefined),
        );
    } else await t.delete("false");
  }

  /** As `pruneTable`, which also takes new rows into the indexes: their size is measured again. */
  protected async pruned(t: Lance.Table, cutoff: number, turn: Turn | "alone") {
    try {
      // A save may be recording the file it is about to delete from. Never touch a
      // document row outside its lock to work around a vector-less batch.
      return turn === "alone"
        ? await pruneTable(t, cutoff, true)
        : await pruneTable(t, cutoff, false, () => this.alone(turn));
    } finally {
      this.usage = undefined;
    }
  }

  /**
   * Deletes the versions of a table that were replaced before `cutoff` and that no search reads.
   * With `alone`, the caller holds the step lock.
   */
  protected async pruneHeld(turn: Turn, name: string, cutoff: number, alone = false) {
    const t = await this.table(name, "read");
    if (!t) return;
    const staying = await this.staying(name, t, cutoff);
    return noted(turn.did, { kind: "versions", table: name, t }, () =>
      this.pruned(t, alone ? staying.alone : staying.before, alone ? "alone" : turn),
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
        for (const [table, { t, at }] of cutoffs) {
          const done = await noted(turn.did, { kind: "versions", table, t }, () =>
            this.pruned(t, at, "alone"),
          );
          if (done === false) return false;
        }
        return true;
      } finally {
        await alone.release();
      }
    }
    return false;
  }
}
