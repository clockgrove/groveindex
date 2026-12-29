/** Collects the changes of one save and writes them in one commit. */
import { AsyncLocalStorage } from "node:async_hooks";
import { type CacheRecord, Changes, documentKey } from "../documents-table.ts";
import { Ledger } from "../ledger.ts";
import { finishChanges } from "../deadline.ts";
import { fingerprint, type Removal } from "../removal.ts";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { arrowTable, rowsFor } from "../arrow-table.ts";
import type * as Lance from "@lancedb/lancedb";
import { damaged, isDamage } from "../errors.ts";
import { VECTOR_COLUMN_PREFIX } from "../store.ts";
import { staged } from "../telemetry.ts";
import type { Row } from "../store.ts";
import { cacheOwner, merge, partRecord, pathsWhere, sizeOfAll, sqlList } from "./rows.ts";
import { isConflict } from "./compact.ts";
import { HAS } from "./layout.ts";
import { LanceCached } from "./cached.ts";

/** How often a save that lost a commit to the upkeep is committed again. LanceDB lets the save win. */
const CONFLICT_TRIES = 5;

/** A refresh met a removal made after it began: it cannot tell what that removed, so it begins again. */
class Overtaken extends Error {}
/** A write that has no number yet found something to write. */
class Unnumbered extends Error {}

/** The numbers a save's rows carry: one for all, or one for each document of a step. */
type Numbering = { seq: number; seqs?: Map<string, number>; strict: boolean };

/** Whether these removals name one of these cached vectors as a vector to erase. */
function namesOne(removals: Removal[], cached: CacheRecord[]): boolean {
  if (removals.some(({ unused }) => unused)) return true;
  const names = new Set(removals.flatMap(({ vectors }) => vectors));
  return (
    names.size > 0 &&
    cached.some(({ embedder, vec }) => names.has(cacheOwner(embedder) + fingerprint(vec)))
  );
}

export abstract class LanceCommits extends LanceCached {
  // Defined by the subjects that build on this one.
  protected abstract goodbye(
    where: string,
    replaced?: boolean,
    name?: string,
    patch?: boolean,
  ): Promise<void>;
  protected abstract kept(rows: Pick<Row, "tree" | "sha256" | "vectors">[]): Promise<void>;

  private readonly numbering = new AsyncLocalStorage<Numbering>();

  /**
   * Runs a write that is not queued, such as a refresh from a source, under one number taken
   * before the source is read: what a newer save stored meanwhile stays. When a removal was made
   * meanwhile, the write begins again under a new number. The work first runs without a number,
   * and one that finds nothing to write takes none and writes nothing.
   */
  async numbered<T>(work: () => Promise<T>): Promise<T> {
    if (this.numbering.getStore()) return work();
    for (let seq = -1; ; seq = (await this.ledger(true)).next()) {
      try {
        return await this.numbering.run({ seq, strict: true }, work);
      } catch (error) {
        if (!(error instanceof Overtaken || error instanceof Unnumbered)) throw error;
      }
    }
  }

  /** Called by a numbered write when it has found something to write, before it reads more. */
  writes(): void {
    const numbers = this.numbering.getStore();
    if (numbers?.strict && numbers.seq < 0) throw new Unnumbered();
  }

  /** Steps account for source writes separately, using only the rows that change the source. */
  protected async directBuild(tree: string) {
    if (!this.numbering.getStore()?.seqs) (await this.ledger())?.sourceWrite(tree);
  }

  /** Runs a step's commit: each document's rows carry the number the ledger gave its work. */
  stamped<T>(seqs: Map<string, number>, work: () => Promise<T>): Promise<T> {
    return this.numbering.run({ seq: Math.max(0, ...seqs.values()), seqs, strict: false }, work);
  }

  async batch(work: (recovered?: boolean) => Promise<void>): Promise<void> {
    await this.save(() => work());
  }

  /** Runs one save of a folder: what it changes in the documents table is one commit, or nothing. */
  private async save(work: () => Promise<void>): Promise<void> {
    if (this.pending) return work();
    const changes = new Changes();
    await this.saving.run(changes, async () => {
      this.removing = undefined;
      try {
        await work();
        await finishChanges(() => this.commit(changes));
      } finally {
        changes.closed = true;
        this.removing = undefined;
      }
    });
  }

  /** What the save that is open changes in a folder's documents table. */
  private readonly saving = new AsyncLocalStorage<Changes>();

  protected get pending(): Changes | undefined {
    const changes = this.saving.getStore();
    return changes?.closed ? undefined : changes;
  }

  /** Adds to the open save's changes, or commits these alone. */
  protected async change(add: (changes: Changes) => void | Promise<void>): Promise<void> {
    const open = this.pending;
    if (open) await add(open);
    else await this.save(() => this.change(add));
  }

  /**
   * Writes what a save has gathered: one commit on the documents table, after the record of what
   * its removed rows leave behind, and the save's vectors in the vector cache at the same time. A
   * kill between the two leaves a cache that has vectors of a save that still waits in the ledger,
   * or that lacks some of a document that is indexed. What follows a save does this first: the
   * upkeep, and the write of another table that says the save is done.
   */
  protected async commit(changes = this.pending): Promise<void> {
    if (!changes) return;
    // One at a time: a second commit of the same save writes what the first has left.
    const before = changes.committing;
    const { promise, resolve } = Promise.withResolvers<void>();
    changes.committing = promise;
    await before;
    try {
      await this.write(changes);
    } finally {
      resolve();
    }
  }

  /** What was gathered leaves the save only once it is written, so a failed commit loses nothing. */
  private async write(changes: Changes): Promise<void> {
    if (!changes.empty || changes.removals.size) this.writes();
    const removals = [...changes.removals.values()];
    const recorded = () => {
      for (const removal of removals)
        if (changes.removals.get(removal.id) === removal) changes.removals.delete(removal.id);
    };
    // The erasure of a removal looks once for what its record names. So a vector that this save's
    // own record names is in the cache before the record is, or it could come after that look.
    if (changes.vectors.length && (changes.empty || namesOne(removals, changes.vectors))) {
      await this.room(sizeOfAll(changes.vectors));
      const cached = changes.vectors.splice(0);
      await staged("cache", () => this.writeCache(cached));
    }
    if (changes.empty && !removals.length) return;
    const ledger = await this.ledger(true);
    const numbers = this.numbering.getStore();
    if (numbers?.strict) await this.yieldToNewer(changes, numbers.seq, ledger);
    // Before anything is recorded: a save that is refused and sent again leaves one record.
    // What a removal writes, such as the record that a sync ends with, goes through on a full disk.
    const sent = [...changes.rows.values()];
    if (changes.vectors.length || sent.some(({ _row }) => _row === "part" || _row === "document"))
      await this.room(sizeOfAll(sent) + sizeOfAll(changes.vectors));
    // Each commit outside the queue takes a number that no row has, which tells `since` of it.
    const next = changes.empty || (numbers && !numbers.strict) ? ledger.last() : ledger.next();
    const seq = numbers?.seq ?? next;
    const queued = numbers && !numbers.strict;
    if (!queued && [...changes.rows.values()].some(({ _row }) => _row === "document"))
      ledger.unqueued(next);
    // Before the rows go: a kill after the commit must not leave their copies unrecorded.
    if (removals.length || changes.removesDocuments) {
      const files = ledger.write(() => {
        for (const removal of removals) ledger.erasure(removal.id, removal);
        if (!changes.removesDocuments) return [];
        ledger.removal(seq);
        // A step's removal has replaced the older waiting work already, when it was queued. One
        // made outside the queue does it here, or an older save that waits would bring back
        // what it removed.
        if (queued) return [];
        return [...changes.removed()].flatMap(
          ([tree, paths]) => ledger.overtake(tree, paths && [...paths], seq).files,
        );
      });
      for (const file of files) await rm(join(this.dir, file), { force: true });
    }
    recorded();
    if (removals.length) this.tendLater();
    if (changes.empty) return;
    const { records, where, bounded, written } = changes.gathered();
    const name = this.layout.rowsName;
    const cached = [...changes.vectors];
    const t = await this.table(name, records.length ? "write" : "modify");
    if (!t) return written();
    if (records.length) await this.beforeRows(t, ledger);
    const save = async () => {
      for (let tries = 1; ; tries++) {
        try {
          if (!records.length) await t.delete(where!);
          else {
            await this.addFields(t);
            for (const record of records)
              record._seq = numbers?.seqs?.get(record.path as string) ?? seq;
            const data = await this.wholeRows(t, records);
            const takesOut = await this.takesOut(t, where, bounded, records);
            await merge(t, "key", takesOut ? where : undefined).execute(data);
          }
          break;
        } catch (error) {
          if (!isConflict(error) || tries >= CONFLICT_TRIES) throw error;
          await t.checkoutLatest();
        }
      }
    };
    // Both tables are open before either is written: making one connects to the folder again.
    const cache = cached.length ? await this.table("vectors", "write") : undefined;
    // Both have ended when this answers, also when one fails: nothing is written without the lock.
    const [saved, kept] = await Promise.allSettled([
      staged("documents", save),
      cache && staged("cache", () => this.intoCache(cache, cached)),
    ]);
    // Damage fails the save, or nobody would hear of it. Any other failure of the cache does not:
    // the documents have their vectors themselves, and a cache that lacks some costs a rebuild time.
    const hidden =
      kept.status === "rejected" && (saved.status === "rejected" || !isDamage(kept.reason));
    if (hidden) {
      this.untidy = true;
      const error = damaged(kept.reason) as { code?: unknown } | undefined;
      const code = typeof error?.code === "string" ? error.code : "unknown";
      console.warn(`vectors: could not write ${cached.length} cached vectors (${code})`);
    }
    if (saved.status === "rejected") {
      this.untidy = true;
      throw saved.reason;
    }
    if (kept.status === "rejected" && !hidden) throw kept.reason;
    // Only now: a merge that failed leaves its changes with the save.
    changes.vectors.splice(0, cached.length);
    written();
  }

  /** A record that leaves a column out would make its merge one of some columns, which is slower. */
  protected wholeRows(t: Lance.Table, records: Record<string, unknown>[]) {
    return rowsFor(this.m.lancedb, t, records);
  }

  /** What a documents table has before rows are written to it. */
  protected async beforeRows(t: Lance.Table, ledger: Ledger, layout = this.layout): Promise<void> {
    const name = layout.rowsName;
    // The table is there, and from here a missing one is damage. Before the rows, or a kill
    // after them would let a table lost later pass for an empty index. Read each time:
    // another program may have reset it.
    if (!ledger.facts(HAS).includes(name)) ledger.fact(HAS + name);
    // Before the first rows, so that no kill leaves rows that a search by words cannot find.
    // Rows are found outside the indexes until the upkeep takes them in.
    await this.addFields(t, layout);
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    for (const column of [...this.scalarColumns(name, layout), "_searchText"])
      if (!have.has(column)) await t.createIndex(column, { config: this.indexOf(column) });
  }

  /**
   * Takes out of a refresh's changes the documents a newer save has stored since the refresh took
   * its number. A document the index does not hold may have been removed since: then the refresh
   * begins again.
   */
  private async yieldToNewer(changes: Changes, seq: number, ledger: Ledger): Promise<void> {
    for (const [tree, paths] of changes.documents()) {
      const stored = await this.storedSeqs(tree, [...paths]);
      changes.withdraw(tree, new Set([...paths].filter((path) => (stored.get(path) ?? 0) > seq)));
      const added = [...paths].some(
        (path) => !stored.has(path) && changes.rows.has(documentKey(tree, path)),
      );
      if (added && ledger.lastRemoval() > seq) throw new Overtaken();
    }
  }

  /**
   * Whether a merge has rows to take out: stored rows that `where` matches and `records` do not
   * write again. A merge that takes rows out compares every row of the table, and one that does not
   * looks its keys up, so a new document and one that keeps its parts are saved without.
   */
  protected async takesOut(
    t: Lance.Table,
    where: string | undefined,
    bounded: boolean,
    records: Record<string, unknown>[],
  ): Promise<boolean> {
    if (where === undefined || !bounded) return where !== undefined;
    const written = new Set(records.map((record) => record.key));
    const stored = await t.query().where(where).select(["key"]).toArray();
    return stored.some((o) => !written.has(o.key));
  }

  /** Writes vectors to the cache by themselves. The caller holds the step lock. */
  protected async writeCache(records: CacheRecord[]): Promise<void> {
    if (records.length) await this.intoCache((await this.table("vectors", "write"))!, records);
  }

  private async intoCache(t: Lance.Table, records: CacheRecord[]): Promise<void> {
    try {
      await this.addCached(t, records);
    } catch (error) {
      this.untidy = true;
      throw error;
    }
  }

  protected async deleteFrom(name: string, where: string): Promise<void> {
    const t = await this.table(name, "modify");
    if (t) await t.delete(where);
  }

  async upsert(rows: Row[]): Promise<void> {
    await this.putRows(rows);
  }

  async mergeVectors(
    rows: (Pick<Row, "key" | "vectors"> & {
      segments: Pick<Row, "key" | "view" | "anchor" | "vectors">[];
    })[],
    seqs: Map<string, number>,
  ): Promise<void> {
    if (!rows.length) return;
    const t = await this.table(this.layout.rowsName, "modify");
    if (!t) return;
    // A partial merge cannot reliably refer to target._seq on indexed fragments.
    // The step lock excludes writes between this key lookup and the merge.
    const current = new Set<string>();
    for await (const batch of t
      .query()
      .where(`key IN (${sqlList([...seqs.keys()])})`)
      .select(["key", "_seq"])) {
      for (const row of batch) if (seqs.get(row.key) === Number(row._seq)) current.add(row.key);
    }
    // Timed views have no row until the vendor returns their boundaries. Copy the current
    // parent under the lock so a concurrent patch also applies to each new view.
    const parents = new Map(
      rows.filter((r) => current.has(r.key) && r.segments.length).map((r) => [r.key, r.segments]),
    );
    if (parents.size) {
      const views: Record<string, unknown>[] = [];
      for (const parent of await t
        .query()
        .where(`key IN (${sqlList([...parents.keys()])})`)
        .toArray()) {
        const fields = this.readFields(parent);
        for (const segment of parents.get(parent.key)!) {
          const view = {
            ...parent,
            ...fields,
            key: segment.key,
            view: segment.view,
            viewAnchor: segment.anchor ? JSON.stringify(segment.anchor) : null,
          };
          for (const { id, column } of this.layout.spaces)
            view[column] = segment.vectors[id] ?? null;
          views.push(view);
        }
      }
      await this.room(sizeOfAll(views));
      const data = await rowsFor(this.m.lancedb, t, views);
      await this.surely(t, () => merge(t, "key").execute(data));
    }
    const records: Record<string, unknown>[] = [];
    for (const { key, vectors } of rows) {
      if (!current.has(key)) continue;
      const record: Record<string, unknown> = { key };
      for (const { id, column } of this.layout.spaces) record[column] = vectors[id] ?? null;
      records.push(record);
    }
    if (!records.length) return;
    await this.room(sizeOfAll(records));
    const data = await arrowTable(this.m.lancedb, records, await t.schema());
    await this.surely(t, () => t.mergeInsert("key").whenMatchedUpdateAll().execute(data));
  }

  async replacePaths(tree: string, paths: string[], rows: Row[], patch = false): Promise<void> {
    if (!rows.length) return this.removePaths(tree, paths);
    if (!paths.length) return this.putRows(rows);
    const where = pathsWhere(tree, paths);
    return this.change(async (changes) => {
      const written = new Set(rows.filter((row) => row.tree === tree).map((row) => row.path));
      await this.goodbye(
        where,
        paths.every((path) => written.has(path)),
        this.layout.rowsName,
        patch,
      );
      changes.remove({ tree, paths });
      await this.putRows(rows);
    });
  }

  private async putRows(rows: Row[]): Promise<void> {
    const records = rows.map((row) => partRecord(row, this.layout));
    return this.change(async (changes) => {
      changes.put(records);
      await this.kept(rows);
    });
  }

  async remove(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    return this.change(async (changes) => {
      await this.goodbye(`key IN (${sqlList(keys)})`);
      changes.remove({ keys });
    });
  }

  async removePaths(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const where = pathsWhere(tree, paths);
    return this.change(async (changes) => {
      await this.goodbye(where);
      changes.remove({ tree, paths });
    });
  }

  /** Commits again what lost to the upkeep. */
  protected async surely(t: Lance.Table, write: () => Promise<unknown>): Promise<void> {
    for (let tries = 1; ; tries++)
      try {
        return void (await write());
      } catch (error) {
        if (!isConflict(error) || tries >= CONFLICT_TRIES) throw error;
        await t.checkoutLatest();
      }
  }

  /** Gives a table the columns of this one's rows that it lacks: other collections' fields. */
  protected async sameColumns(t: Lance.Table): Promise<void> {
    const own = await this.table(this.layout.rowsName, "read");
    const has = new Set((await t.schema()).fields.map(({ name }) => name));
    const lacks = ((await own?.schema())?.fields ?? []).filter(
      ({ name }) => !has.has(name) && !name.startsWith(VECTOR_COLUMN_PREFIX),
    );
    if (lacks.length)
      await t.addColumns(
        lacks.map(({ name, type }) => {
          const sql = { Utf8: "Utf8", Float64: "Float64" }[String(type)] ?? "List(Utf8)";
          return { name, valueSql: `arrow_cast(NULL, '${sql}')` };
        }),
      );
  }
  /**
   * An upkeep or a write that failed, or a program that was killed, may have left files that no
   * version names. The next upkeep deletes them first. So does a program's first one.
   */
  protected untidy = true;

  /** The removal the open batch makes. Its record is written with the batch. */
  protected removing?: Removal;
}
