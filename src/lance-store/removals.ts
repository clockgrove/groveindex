/** What a removal leaves behind, recorded for its erasure. */
import { randomUUID } from "node:crypto";
import { cachePrefix } from "../embedder.ts";
import { PARTS } from "../documents-table.ts";
import {
  fingerprint,
  REPLACED_KEEP_MS,
  type Removal,
  type RemovalStatus,
  undeletable,
} from "../removal.ts";
import type { Row } from "../store.ts";
import { FORGET_BATCH, sqlList, vectorColumns } from "./rows.ts";
import { KEEP_VERSIONS_MS, behind } from "./compact.ts";
import { LanceRecords } from "./records.ts";

/** How long the vectors a rebuild needs again are kept for one that never ends. */
const REBUILD_MS = 24 * 60 * 60_000;

const MEDIA_KINDS: readonly string[] = ["image", "audio", "video"];

export abstract class LanceRemovals extends LanceRecords {
  /** What removing documents still has to do, the oldest first. */
  async removals(): Promise<Removal[]> {
    return ((await this.ledger())?.erasures<Removal>() ?? []).sort((a, b) => a.at - b.at);
  }

  protected async recordRemoval(removal: Removal): Promise<void> {
    const { id } = removal;
    const open = this.pending;
    if (open) open.removals.set(id, removal);
    else (await this.ledger(true)).erasure(id, removal);
  }

  protected async unrecordRemovals(removals: Removal[]): Promise<void> {
    const ids = removals.map((r) => r.id);
    const ledger = await this.ledger(true);
    // The record names the removed documents. The names go first, and the record only once
    // nothing of them is left beside the ledger's file: until then the erasure is not done.
    ledger.write(() => {
      for (const { ids: _, ...removal } of removals) ledger.erasure(removal.id, removal);
      // The copy may name them too, where it lists what a restore left out.
      if (ledger.copied() && (this.copy?.names(removals) ?? true))
        ledger.mark("forget", randomUUID());
    });
    if (!ledger.checkpoint()) return this.tendLater();
    ledger.write(() => {
      for (const id of ids) ledger.erasure(id);
      if (removals.some((r) => !r.replaced)) ledger.completed();
      // The change that drops the record names them too, so a copy gets a new base instead.
      ledger.rebase();
    });
  }

  protected startRemoval(): Removal {
    this.removing ??= {
      id: randomUUID(),
      at: Date.now(),
      rewrittenAt: 0,
      vectors: [],
      media: [],
      unused: false,
      replaced: true,
      fragments: {},
    };
    return this.removing;
  }

  /**
   * Records that the rows this matches are about to go, when there are any. `replaced` says that
   * each of their documents is written again in the same batch.
   */
  protected async goodbye(
    where: string,
    replaced = false,
    name = this.layout.rowsName,
    patch = false,
  ): Promise<void> {
    const vectors = new Set<string>();
    const media = new Set<string>();
    const files = new Set<number>();
    let patchTree = "";
    const patches = new Map<string, Map<number, number>>();
    const ids: Record<string, Set<string>> = {};
    const t = await this.table(name, "read");
    if (!t) return;
    const columns =
      name === this.layout.rowsName
        ? this.layout.spaces.map((s) => s.column)
        : await vectorColumns(t);
    for await (const batch of t
      .query()
      .where(where)
      .withRowId()
      .select(["tree", "path", "sha256", "viewKind", ...(patch ? [] : columns)])) {
      for (const row of batch) {
        const fragment = Number(BigInt(row._rowid) >> 32n);
        // A patch keeps the vectors and media. Its old fields follow just this document
        // if a later removal takes one document out of a batch.
        if (patch) {
          patchTree = row.tree;
          const held = patches.get(row.path) ?? new Map<number, number>();
          held.set(fragment, (held.get(fragment) ?? 0) + 1);
          patches.set(row.path, held);
          continue;
        }
        files.add(fragment);
        (ids[row.tree] ??= new Set()).add(row.path);
        const own = cachePrefix(row.tree);
        if (MEDIA_KINDS.includes(row.viewKind)) media.add(own + row.sha256);
        for (const column of columns) {
          const vector = row[column] as { toArray(): Float32Array } | null;
          if (vector) vectors.add(own + fingerprint(vector.toArray()));
        }
      }
    }
    // All rows of a patch belong to the same collection. Share one ledger record
    // among documents with the same footprint, so removing one adds no other file.
    if (patches.size) {
      const groups = new Map<string, Removal>();
      for (const [path, held] of patches) {
        const fragments = [...held.keys()].sort((a, b) => a - b);
        const key = fragments.join(",");
        const record: Removal = groups.get(key) ?? {
          id: randomUUID(),
          at: Date.now(),
          rewrittenAt: 0,
          vectors: [],
          media: [],
          unused: false,
          replaced: true,
          patch: true,
          ids: { [patchTree]: [] as string[] },
          fragments: { [name]: fragments },
        };
        record.patchRows ??= fragments.map(() => 0);
        for (const [i, id] of fragments.entries())
          record.patchRows[i] = record.patchRows[i]! + held.get(id)!;
        record.ids![patchTree]!.push(path);
        groups.set(key, record);
      }
      for (const record of groups.values()) await this.recordRemoval(record);
    }
    if (!files.size) return;
    const removal = this.startRemoval();
    const fragments = removal.fragments!;
    fragments[name] = [...new Set([...(fragments[name] ?? []), ...files])];
    if (!replaced) delete removal.replaced;
    removal.vectors = [...new Set([...removal.vectors, ...vectors])];
    removal.media = [...new Set([...removal.media, ...media])];
    removal.ids = Object.fromEntries(
      Object.entries({ ...removal.ids, ...ids }).map(([tree, gone]) => [
        tree,
        [...new Set([...(removal.ids?.[tree] ?? []), ...gone])],
      ]),
    );
    await this.recordRemoval(removal);
  }

  /**
   * Every cached vector and vendor job of a collection, or of all, may now be one that no document
   * uses. When the collection is rebuilt from them, that is known once it is built.
   */
  protected async forgetUnused(tree?: string, rebuilding?: string): Promise<void> {
    const removal = this.startRemoval();
    delete removal.replaced;
    const all = tree === undefined || (removal.unused && !removal.unusedIn);
    if (all) delete removal.unusedIn;
    else removal.unusedIn = [...new Set([...(removal.unusedIn ?? []), tree])];
    removal.unused = true;
    if (rebuilding !== undefined) removal.rebuilding = rebuilding;
    await this.recordRemoval(removal);
  }

  /** Records that a batch took back documents the queue holds: they may be in no other table. */
  async withdrawn(): Promise<void> {
    const removal = this.startRemoval();
    delete removal.replaced;
    await this.recordRemoval(removal);
  }

  /** What a rewritten document still holds is not gone. */
  protected async kept(rows: Pick<Row, "tree" | "sha256" | "vectors">[]): Promise<void> {
    const removal = this.removing;
    if (!removal || (!removal.vectors.length && !removal.media.length)) return;
    const vectors = new Set(
      rows.flatMap((r) =>
        Object.values(r.vectors).map((v) => cachePrefix(r.tree) + fingerprint(v)),
      ),
    );
    const media = new Set(rows.map((r) => cachePrefix(r.tree) + r.sha256));
    const next = {
      vectors: removal.vectors.filter((v) => !vectors.has(v)),
      media: removal.media.filter((m) => !media.has(m)),
    };
    if (
      next.vectors.length === removal.vectors.length &&
      next.media.length === removal.media.length
    )
      return;
    Object.assign(removal, next);
    await this.recordRemoval(removal);
  }

  /** Why the last try to delete the files of `Ledger.kept` failed. The upkeep makes no other. */
  protected undeleted: { error?: unknown } = {};
  /** Shares that with the store of the same folder that a change of embedders turns to. */
  sharesUndeleted(other: LanceRemovals): void {
    this.undeleted = other.undeleted;
  }
  /** Told of each such failure. */
  onUndeleted?: (error: unknown) => void;

  async removal(): Promise<RemovalStatus> {
    const ledger = await this.ledger();
    const since = ledger?.oldestRemoval();
    const { over, waiting } = await this.earlier();
    const erased = since === undefined && !over.length && !waiting.length;
    // A copy in a bucket still holds them until its new base has landed and its old files are deleted,
    // those that a writer before this one left included. Whose they are, and how old, is not known
    // by then, so no time is given before which every removal is complete.
    const { base, taken } = ledger?.marks() ?? {};
    const behind = ledger?.copied() && (base || taken || ledger.deletes().length);
    // Nor is it of files from when this folder was a follower's, which can hold what was removed
    // at any time before.
    const keeps = ledger?.keeps();
    const unknown = behind || keeps;
    return {
      complete: erased && !unknown,
      ...(since !== undefined && !unknown && { since: new Date(since).toISOString() }),
      ...(waiting.length && { rebuild: waiting.sort() }),
      ...(keeps &&
        this.undeleted.error !== undefined && { error: undeletable(this.undeleted.error) }),
      ...this.copy?.backups?.holding(erased ? ledger!.erased() : undefined),
    };
  }

  /**
   * Whether a removal has waited long enough for its next step. The earlier version of a document
   * that was saved again waits longer for its first, the rewrite, unless it goes with another's.
   */
  protected readonly cleanupAt = ({
    at,
    rewrittenAt,
    replaced,
  }: Pick<Removal, "at" | "rewrittenAt" | "replaced">) =>
    // Leave time for the versions read before the rewrite to age out too.
    Math.max(at, rewrittenAt) +
    (replaced && !rewrittenAt ? REPLACED_KEEP_MS - 2 * KEEP_VERSIONS_MS : KEEP_VERSIONS_MS);

  protected readonly ripe = (record: Pick<Removal, "at" | "rewrittenAt" | "replaced">) =>
    this.cleanupAt(record) < Date.now();

  /** The removals that wait for no rebuild. */
  protected async notRebuilding<T extends Pick<Removal, "at" | "rebuilding">>(
    held: T[],
  ): Promise<T[]> {
    const ready: T[] = [];
    for (const removal of held) {
      const { rebuilding, at } = removal;
      const waits =
        rebuilding !== undefined &&
        at > Date.now() - REBUILD_MS &&
        !(await this.builtFrom(rebuilding));
      if (!waits) ready.push(removal);
    }
    return ready;
  }

  /** Which of these hashes, each after its collection's prefix, are those of a part in this table. */
  protected async holding(name: string, hashes: string[]): Promise<string[]> {
    const t = hashes.length ? await this.table(name, "read") : undefined;
    const found: string[] = [];
    for (let i = 0; t && i < hashes.length; i += FORGET_BATCH) {
      const list = hashes.slice(i, i + FORGET_BATCH).map((h) => h.slice(h.lastIndexOf("/") + 1));
      const where = `${PARTS} AND sha256 IN (${sqlList(list)})`;
      for (const row of await t.query().where(where).select(["tree", "sha256"]).toArray())
        found.push(cachePrefix(row.tree) + row.sha256);
    }
    return found;
  }
}
