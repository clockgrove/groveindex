/** Erases what was removed from every file and cache. */
import { CANARY_VIEW } from "../canary.ts";
import { cachePrefix } from "../embedder.ts";
import { PARTS } from "../documents-table.ts";
import { deleted, syncFolders } from "../durable.ts";
import { newest } from "../lance-files.ts";
import { BESIDE } from "../ledger.ts";

import { fingerprint, type Removal, type RemovalStatus } from "../removal.ts";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { type EraseOptions } from "../store.ts";
import type { UpkeepWork } from "../telemetry.ts";
import { FORGET_BATCH, cacheOwner, sqlString, vectorColumns } from "./rows.ts";
import { KEEP_VERSIONS_MS, type Turn, isConflict } from "./compact.ts";
import { LanceBeside } from "./beside.ts";
import { noted } from "./work.ts";

export abstract class LanceErasure extends LanceBeside {
  /** Capture all source files before dropping a collection, including its build record. */
  protected async removingTree(name: string, tree: string) {
    const removal = this.startRemoval();
    const ids = new Set(removal.ids?.[tree]);
    const t = await this.table(name, "read");
    if (!t) return;

    const fragments = new Set(removal.fragments![name]);
    for await (const batch of t
      .query()
      .where(`tree = ${sqlString(tree)}`)
      .withRowId()
      .select(["path", "_row"]))
      for (const { path, _row, _rowid } of batch) {
        if (_row === "document") ids.add(path);
        fragments.add(Number(BigInt(_rowid) >> 32n));
      }
    removal.fragments![name] = [...fragments];
    removal.ids = { ...removal.ids, [tree]: [...ids] };
    await this.recordRemoval(removal);
  }

  /**
   * Takes collections out of the tables of earlier embedders. They are built again in this
   * store's own table, so nothing reads those rows any more. It is a removal like any other.
   */
  protected async leaveEarlier(
    trees: string[],
    rebuilding?: string,
    did: UpkeepWork[] = [],
  ): Promise<void> {
    const found = await this.besides(this.layout.rowsName);
    if (![...found.values()].flat().some((tree) => trees.includes(tree))) return;
    await this.batch(async () => {
      const gone: [string, string][] = [];
      for (const [name, held] of found)
        for (const tree of held.filter((tree) => trees.includes(tree))) {
          gone.push([name, `tree = ${sqlString(tree)}`]);
          await this.forgetUnused(tree, rebuilding);
          await this.removingTree(name, tree);
        }
      // The record comes before the rows go.
      await this.commit();
      for (const [name, where] of gone) {
        const t = await this.table(name, "read");
        await noted(did, { kind: "erasure", table: name, t }, () => this.deleteFrom(name, where));
      }
    });
  }

  /**
   * Whether this table, which is not the recorded embedders', is one that a reindex switched away
   * from. The folder of a server that follows a copy has no ledger to say so. Its writer writes
   * the recorded embedders' table alone.
   */
  async left(): Promise<boolean> {
    if (!existsSync(join(this.dir, "ledger.db"))) return true;
    return (await this.bare()).facts(BESIDE).includes(this.layout.rowsName);
  }

  /**
   * Takes out of the tables of a reindex what this one no longer holds the same, so that an
   * erasure leaves no removed document and no replaced text there. Answers whether it did. The
   * caller holds the step lock.
   */
  private async clearAside(): Promise<boolean> {
    const names = await this.aside();
    if (!names.length) return true;
    // A program that has not turned to the table that counts leaves this to one that has.
    if (names.includes(this.layout.rowsName)) return false;
    await this.findStale(names, async (read) => {
      read();
      return true;
    });
    for (const name of names) {
      const found = this.stale.get(name)!;
      await this.takeBeside(name, found.documents);
      found.documents = [];
    }
    return true;
  }

  /**
   * What an erasure may say is done once it has written the files again: each record whose rows
   * are gone from every table. A save records what its rows leave behind before it takes them
   * out, both in one hold of the step lock, so the records are read with that lock held. The tables
   * are compared whole before it, as saves wait for the lock. Nothing when another upkeep came
   * between.
   */
  private async erasable(turn: Turn) {
    const names = await this.aside();
    if (names.length && !names.includes(this.layout.rowsName)) {
      const found = await this.findStale(names, async (read) => {
        const brief = await this.alone(turn);
        if (!brief) return false;
        try {
          read();
        } finally {
          await brief.release();
        }
        return true;
      });
      if (!found) return undefined;
    }
    const held = await this.alone(turn);
    if (!held) return undefined;
    try {
      if (!(await this.clearAside())) return undefined;
      // Pair the patch counts with exactly this manifest. A later save records
      // its patch before committing it, so reading the two separately can hide
      // a deletion. The upkeep lock keeps the manifest until we have read it.
      return {
        records: await this.removals(),
        manifest: await newest(this.folderOf(this.layout.rowsName)),
      };
    } finally {
      await held.release();
    }
  }

  /** What a rebuild left in the tables of earlier embedders. A store of other ones leaves it alone. */
  private async leftover(): Promise<string[]> {
    const { current, over } = await this.earlier();
    return current === this.layout.rowsName ? over : [];
  }

  async eraseDue(): Promise<boolean> {
    await this.commit();
    const ledger = await this.ledger();
    if (this.undeleted.error === undefined && ledger?.keeps(Date.now() - KEEP_VERSIONS_MS))
      return true;
    const next = ledger?.nextErasures() ?? [];
    const ready = await this.notRebuilding(next);
    for (const record of ready) if (!this.ripe(record)) this.tendLater(this.cleanupAt(record));
    return ready.some(this.ripe) || (await this.leftover()).length > 0;
  }

  /**
   * First every file that held a removed document is written again without it, for several removals
   * together. The replaced files go once no search can be reading them.
   */
  async erase(options: EraseOptions = {}): Promise<RemovalStatus> {
    // One upkeep call runs per folder. This store's own can take longer than a lock is waited for.
    await this.idle();
    const turn: Turn = { held: await this.waited("upkeep"), did: [] };
    const began = performance.now();
    try {
      return await this.eraseNow(turn, options);
    } catch (error) {
      this.untidy = true;
      if (!isConflict(error)) throw error;
      this.tendLater();
      return this.removal();
    } finally {
      turn.held?.release();
      this.tended(began, turn.did);
    }
  }

  /**
   * Deletes the files that this folder kept as a follower, for searches from before it became the
   * writer. The caller holds the upkeep lock, so no table is dropped and made again meanwhile.
   *
   * A failure is told and keeps no other erasure waiting. Only a new start or `now` tries again.
   */
  private async dropKept(did: UpkeepWork[], now = false): Promise<void> {
    if (this.undeleted.error !== undefined && !now) return;
    const ledger = await this.ledger();
    const paths = ledger?.kept(now ? undefined : Date.now() - KEEP_VERSIONS_MS) ?? [];
    if (!paths.length) return;
    const gone: string[] = [];
    const failures: unknown[] = [];
    /** Answers whether every one of them is gone. */
    const drop = async (group: string[]) => {
      const tries = await Promise.allSettled(group.map((path) => deleted(join(this.dir, path))));
      const failed = tries.flatMap((one) => (one.status === "rejected" ? [one.reason] : []));
      gone.push(...group.filter((_, i) => tries[i]!.status === "fulfilled"));
      failures.push(...failed);
      return !failed.length;
    };
    await Promise.all(
      [...Map.groupBy(paths, (path) => path.split("/")[0]!)].map(async ([folder, table]) => {
        const name = folder.replace(/\.lance$/, "");
        // The writer before can have dropped it. One that cannot be opened may still have rows.
        const t = await this.table(name, "read").then(
          (found) => found ?? ("gone" as const),
          () => undefined,
        );
        // A version goes before the files it names. One that stays keeps those of its table alone.
        const { versions = [], others = [] } = Object.groupBy(table, (path) =>
          path.includes("/_versions/") ? "versions" : "others",
        );
        await noted(did, { kind: "versions", table: name, t }, async () => {
          if (await drop(versions)) await drop(others);
          const own = new Set(table);
          return gone.some((path) => own.has(path));
        });
      }),
    );
    try {
      // Else a power cut can bring a file back that nothing lists any more.
      for (const folder of new Set(gone.map((path) => dirname(join(this.dir, path)))))
        if (existsSync(folder)) await syncFolders(folder, folder);
      ledger!.unkept(gone);
    } catch (error) {
      failures.push(error);
    }
    this.undeleted.error = failures[0];
    if (failures.length) this.onUndeleted?.(failures[0]);
  }

  protected async eraseNow(turn: Turn, options: EraseOptions = {}): Promise<RemovalStatus> {
    await this.commit();
    await this.dropKept(turn.did, options.now);
    await this.leaveEarlier(await this.leftover(), undefined, turn.did);
    let held = await this.removals();
    const freeOf = async (all: Removal[]) => (options.now ? all : await this.notRebuilding(all));
    const unwritten = (all: Removal[]) => all.filter((r) => !r.rewrittenAt);
    const free = await freeOf(held);
    // Also what an upkeep that came first has written again.
    const rebuilt = options.built && free.some((r) => r.rebuilding !== undefined);
    const o = { ...options, now: options.now || rebuilt };
    // A sync that removed documents rewrites its files at once.
    const atOnce = o.removed;
    let due = unwritten(free);
    let manifest: string | undefined;
    if (due.length > 0 && (o.now || atOnce || due.some(this.ripe))) {
      const found = await this.erasable(turn);
      if (!found) return this.removal();
      held = found.records;
      manifest = found.manifest;
      due = unwritten(await freeOf(held));
      // A patch has its own deadline, unless this removal also takes its document.
      const removed = new Map<string, Set<string>>();
      for (const record of due)
        if (!record.replaced)
          for (const [tree, paths] of Object.entries(record.ids ?? {})) {
            const ids = removed.get(tree) ?? new Set<string>();
            for (const path of paths) ids.add(path);
            removed.set(tree, ids);
          }
      const wholeReset = due.some((r) => r.unused && !r.unusedIn);
      if (!wholeReset && !o.now)
        due = due.filter(
          (r) =>
            !r.patch ||
            this.ripe(r) ||
            Object.entries(r.ids ?? {}).some(([tree, paths]) =>
              paths.some((path) => removed.get(tree)?.has(path)),
            ),
        );
    } else due = [];
    // After the records are read, so that it covers each. Work that only a later release can read
    // may hold a removed document. Then nothing here says that the document is erased, until that
    // work is done or cancelled.
    if (due.length > 0 && (await this.trimQueue())) {
      await this.forget(due);
      await this.settleLedger(due);
      if ((await this.rewrite(turn, due, { records: held, manifest })) === false)
        return this.removal();
      // No earlier than its last versions, also when the clock was set back meanwhile.
      let rewrittenAt = Date.now();
      for (const name of await this.tablesHeld())
        for (const v of await (await this.table(name, "read"))!.listVersions())
          rewrittenAt = Math.max(rewrittenAt, v.timestamp.getTime());
      await this.batch(async () => {
        for (const removal of due) {
          Object.assign(removal, { rewrittenAt, vectors: [], media: [] });
          await this.recordRemoval(removal);
        }
      });
    }
    // What follows waits for running searches, and one by example can need the step lock.

    const cutoff = o.now ? Date.now() + 1_000 : Date.now() - KEEP_VERSIONS_MS;
    const done = held.filter((r) => r.rewrittenAt > 0 && r.rewrittenAt < cutoff);
    if (done.length === 0 && !o.now) return this.removal();
    const rewritten = Math.max(0, ...done.map((r) => r.rewrittenAt));
    if (!(await this.prune(turn, cutoff, rewritten))) {
      this.tendLater();
      return this.removal();
    }
    const strays = await this.sweepQueue(cutoff);
    // A copy in a bucket lets go of the files first: the record stays until it has.
    const swept = done.length === 0 || !this.copy || (await this.copy.reach(true));
    if (!swept) this.tendLater();
    if (!swept || done.length === 0) return this.removal();
    // A queue file too new to tell from one being written may hold a removed document.
    if (strays) {
      this.tendLater();
      return this.removal();
    }
    await this.batch(() => this.unrecordRemovals(done));
    // The copy in a bucket gets a base without the record; `removal` says so until it has.
    await this.copy?.reach();
    return this.removal();
  }

  /** Record the cache sources before deleting their rows, also on a collection reset. */
  protected async cacheSources(removal: Removal, where: string, files = new Set<number>()) {
    const cache = await this.table("vectors", "read");
    if (!cache) return false;
    let matched = false;
    for await (const batch of cache.query().where(where).select(["_rowid"]))
      for (const { _rowid } of batch) {
        matched = true;
        files.add(Number(BigInt(_rowid) >> 32n));
      }
    if (!files.size || !removal.fragments) return matched;
    removal.fragments.vectors = [...new Set([...(removal.fragments.vectors ?? []), ...files])];
    (await this.ledger(true)).erasure(removal.id, removal);
    return matched;
  }

  /** Drops the cached vectors and vendor jobs of removed documents. */
  private async forget(removals: Removal[]): Promise<void> {
    const vectors = new Set(removals.flatMap((r) => r.vectors));
    const media = new Set(removals.flatMap((r) => r.media));
    const unused = removals.some((r) => r.unused);
    const unusedIn = removals.some((r) => r.unused && !r.unusedIn)
      ? undefined
      : new Set(removals.flatMap((r) => r.unusedIn ?? []).map(cachePrefix));
    const live = new Set<string>();
    const goes = (removed: Set<string>, embedder: string, name: string) => {
      const own = cacheOwner(embedder);
      return (
        removed.has(own + name) || (unused && unusedIn?.has(own) !== false && !live.has(own + name))
      );
    };
    const aside = await this.aside();
    if (unused)
      for (const name of [this.layout.rowsName, ...aside]) {
        const t = await this.table(name, "read");
        if (!t) continue;
        const columns = await vectorColumns(t);
        for await (const batch of t
          .query()
          .select(["tree", "sha256", ...columns])
          .where(PARTS))
          for (const row of batch) {
            const own = cachePrefix(row.tree);
            live.add(own + row.sha256);
            for (const column of columns) {
              const vector = row[column] as { toArray(): Float32Array } | null;
              if (vector) live.add(own + fingerprint(vector.toArray()));
            }
          }
      }
    // Nothing reads an entry under no collection's key.
    const stray = `NOT starts_with(embedder, '/') AND view != ${sqlString(CANARY_VIEW)}`;
    const files = new Set<number>();
    const gone: string[] = [];
    // A picture's vectors in spaces that no table has it in yet are found by its own hash. While a
    // reindex goes on, those of a picture that is still indexed stay for it.
    const shared = new Set<string>();
    for (const name of [this.layout.rowsName, ...aside])
      for (const own of await this.holding(name, [...media])) shared.add(own);
    const cachedGoes = (embedder: string, sha256: string, vec: ArrayLike<number>) => {
      const own = cacheOwner(embedder) + sha256;
      if (media.has(own) && !shared.has(own)) return true;
      if (aside.length && (shared.has(own) || live.has(own))) return false;
      return goes(vectors, embedder, fingerprint(vec));
    };
    const cache =
      vectors.size > 0 || media.size > 0 || unused
        ? await this.table("vectors", "read")
        : undefined;
    if (cache)
      for await (const batch of cache.query().where("starts_with(embedder, '/')").withRowId())
        for (const row of batch) {
          if (cachedGoes(row.embedder, row.sha256, row.vec.toArray())) {
            files.add(Number(BigInt(row._rowid) >> 32n));
            gone.push(
              `(sha256 = ${sqlString(row.sha256)} AND view = ${sqlString(row.view)} AND embedder = ${sqlString(row.embedder)})`,
            );
          }
        }
    const ledger = await this.ledger();
    for (const key of ledger?.vendorJobKeys() ?? [])
      if (!key.embedder.startsWith("/") || goes(media, key.embedder, key.sha256))
        ledger!.removeVendorJobs(key.embedder, [key]);
    const strays = await this.cacheSources(removals[0]!, stray, files);
    if (!strays && !gone.length) return;
    await this.batch(async () => {
      if (strays) await this.deleteFrom("vectors", stray);
      for (let i = 0; i < gone.length; i += FORGET_BATCH)
        await this.deleteFrom("vectors", gone.slice(i, i + FORGET_BATCH).join(" OR "));
    });
  }

  /**
   * The ledger's settled rows keep their counts and nothing that names a removed document. Then the
   * file beside the ledger is folded in, which is where a cleared row's bytes stay until then.
   */
  private async settleLedger(removals: Removal[]): Promise<void> {
    const ledger = await this.ledger(true);
    const through = ledger.last();
    for (const tree of new Set(removals.flatMap((removal) => Object.keys(removal.ids ?? {})))) {
      const ids = [...new Set(removals.flatMap((removal) => removal.ids?.[tree] ?? []))];
      const kept = new Set(ledger.waiting(tree).map(({ id }) => id));
      for (let i = 0; i < ids.length; i += FORGET_BATCH)
        for (const { path } of await this.sourcesByPaths(tree, ids.slice(i, i + FORGET_BATCH)))
          kept.add(path);
      ledger.erase(
        tree,
        ids.filter((id) => !kept.has(id)),
        through,
      );
    }
    // Early, and it may be refused: the one that counts follows the erasure's record.
    ledger.checkpoint();
  }
}
