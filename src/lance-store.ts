/**
 * The LanceDB store, in a folder: one documents table per set of embedders (`documents-table.ts`),
 * which a save changes in one commit, and one `vectors` table caching vectors by content and
 * embedder. Other embedders mean a fresh table, rebuilt from the source. LanceDB is pinned exactly
 * and imported only after the platform check.
 *
 * Writers hold the folder's step lock. Reads never create, repair or write anything.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { CANARY_VIEW } from "./canary.ts";
import {
  connectFolder,
  folderBytes,
  freeBytes,
  refuseNetworkDrive,
  syncFolders,
} from "./durable.ts";
import { cachePrefix } from "./embedder.ts";
import {
  builtKey,
  builtRecord,
  type CacheRecord,
  Changes,
  documentKey,
  documentRecord,
  EMBEDDERS_KEY,
  embeddersRecord,
  PARTS,
  RECORD_COLUMNS,
  SOURCE_COLUMNS,
  toBuilt,
  toEmbedders,
  toSource,
} from "./documents-table.ts";
import type { IndexStatus } from "./contract/status.ts";
import type { CopySettings, FolderCopy } from "./folder-copy.ts";
import { BESIDE, Ledger, type Mark } from "./ledger.ts";
import { type Held, isServed, lock, tryLock } from "./ledger-lock.ts";
import { checkDeadline, endSignal, finishChanges } from "./deadline.ts";
import { fingerprint, REPLACED_KEEP_MS, type Removal, type RemovalStatus } from "./removal.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  opendir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import type * as Arrow from "apache-arrow";
import { arrowTable } from "./arrow-table.ts";
import type * as Lance from "@lancedb/lancedb";
import { damaged, GroveIndexError, isDamage, REBUILD } from "./errors.ts";
import { lacksFile, newest } from "./lance-files.ts";
import { TableReads, versionRead } from "./table-reads.ts";
import { defaultCacheLimit } from "./memory.ts";
import { tellingWords } from "./common-words.ts";
import { plainWords, queryText } from "./portable.ts";
import type { Reindex } from "./reindex.ts";
import {
  checkFormat,
  ADOPTING,
  FOLLOWING,
  notWriter,
  PUBLISHED,
  FOLDER_FORMAT_VERSION,
  FORMAT_TABLE,
  type IndexFormat,
  initializeFormat,
  queueFormat,
  queueFormatOf,
  readsQueueFormat,
  unsupportedFormat,
} from "./index-format.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { sha256Hex, type ViewKind } from "./source.ts";
import {
  checkFields,
  FIXED_COLUMNS,
  type FilterTerm,
  type EraseOptions,
  type FieldValue,
  type RowName,
  resetOriginPaths,
  VECTOR_COLUMN_PREFIX,
} from "./store.ts";
import { operate, Operation, spent, staged } from "./telemetry.ts";
import { HEARD, heardMark } from "./transcriber.ts";
import { compileFilter } from "./where.ts";
import type {
  SidecarFields,
  BuiltFrom,
  CachedVector,
  CollectionRecord,
  JobRecord,
  EmbedderRecord,
  Fields,
  Hit,
  Row,
  SourceRow,
  StoredRow,
  Store,
  StoreQuery,
} from "./store.ts";

interface LanceModules {
  lancedb: typeof Lance;
  arrow: typeof Arrow;
}

export interface LanceStoreOptions {
  /** The embedders whose vectors the rows table holds, one column each; the first is the image and text space. */
  embedders: { id: string; revision: string; dimension: number }[];
  /** The collection's field declaration; one column each. */
  fields: Fields;
  /** For tests: the platform to check instead of this process's. */
  platform?: { platform: string; arch: string };
  /** For tests: how LanceDB is imported. */
  importLance?: () => Promise<LanceModules>;
  /** How long a write waits for another program's step, in milliseconds; 60,000 when absent. */
  lockTimeoutMs?: number;
  /** For tests: the free bytes of the folder's disk. */
  freeBytes?: (dir: string) => Promise<number>;
}

const importLanceDefault = async (): Promise<LanceModules> => ({
  lancedb: await import("@lancedb/lancedb"),
  arrow: await import("apache-arrow"),
});

let limitSetting: number | undefined;
let shared: { limit: number; lancedb: typeof Lance; session: Lance.Session } | undefined;

/** Sets the bytes LanceDB's caches may hold in this process, shared by every store opened after; undefined restores the default (defaultCacheLimit()). */
export function setCacheLimit(bytes: number | undefined): void {
  if (bytes !== undefined && !(Number.isSafeInteger(bytes) && bytes > 0))
    throw new GroveIndexError(
      "invalid_input",
      "The cache limit must be a positive whole number of bytes.",
      {
        details: { bytes },
      },
    );
  limitSetting = bytes;
}

/** The limit in force now. */
export const cacheLimit = (): number => limitSetting ?? defaultCacheLimit();

/** The part of the cache limit that is for indexes. */
const indexCacheLimit = (limit = cacheLimit()): number => Math.floor((limit * 3) / 4);

/** What LanceDB's caches may hold, and hold now. */
export const cacheUse = () => ({
  index: indexCacheLimit(),
  metadata: cacheLimit() - indexCacheLimit(),
  used: Number(shared?.session.sizeBytes() ?? 0),
});

/** One session for the process: three quarters of the limit for the index cache, the rest for metadata. */
function sharedSession(lancedb: typeof Lance): Lance.Session {
  const limit = cacheLimit();
  if (shared?.limit !== limit || shared.lancedb !== lancedb) {
    const index = indexCacheLimit(limit);
    shared = {
      limit,
      lancedb,
      session: new lancedb.Session(BigInt(index), BigInt(limit - index)),
    };
  }
  return shared.session;
}

const sqlString = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const sqlList = (xs: string[]): string => xs.map(sqlString).join(", ");
const byKey = (a: { key: string }, b: { key: string }): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/**
 * Bumped whenever the tables' columns change, so tables of another layout are never opened. Bump
 * `FOLDER_FORMAT_VERSION` with it: see `test/index-layout.test.ts`.
 */
const FOLDER_LAYOUT = "6";

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/** The rows table's vector column of the space `id`: readable, and unique per id through its hash. */
const vectorColumn = (id: string): string =>
  `${VECTOR_COLUMN_PREFIX}${safe(id)}_${sha256Hex(id).slice(0, 12)}`;

type TableKey = { id: string; revision: string };

const DOCUMENTS = "documents_";

/**
 * A folder's documents table: `documents_<start of the id and revision>_<hash of every space and
 * the layout>`. The start is short, because Windows limits a path to 259 characters and LanceDB
 * makes long ones under the table's name.
 */
export function documentsTableName(embedders: TableKey[]): string {
  const hash = sha256Hex(
    JSON.stringify({ layout: FOLDER_LAYOUT, spaces: embedders.map((e) => [e.id, e.revision]) }),
  );
  const first = embedders[0];
  const name = safe(`${first?.id ?? ""}_${first?.revision ?? ""}`);
  return `${DOCUMENTS}${name.slice(0, 24)}_${hash.slice(0, 12)}`;
}

/**
 * The longest path of an index folder on Windows: a path has 259 characters there, and the longest
 * file of an index is `/<documents table>.lance/_indices/<uuid>/bitmap_page_lookup.lance`.
 */
const WINDOWS_FOLDER = 134;

type Mode = "read" | "modify" | "write";

/**
 * How the text index splits and matches words. Written out in full so an upgrade of LanceDB keeps it;
 * an index keeps what it was built with. `icu` finds words in text without spaces. It reads text
 * without punctuation (`plainWords`). Common words stay in, so that "the who" finds something.
 */
const FULL_TEXT = {
  withPosition: true,
  baseTokenizer: "icu",
  language: "English",
  maxTokenLength: 40,
  lowercase: true,
  stem: true,
  removeStopWords: false,
  asciiFolding: true,
  blockSize: 128,
} satisfies Partial<Lance.FtsOptions>;

/** One documents table: its name, its declared fields and its vector columns. */
export type TableLayout = ReturnType<typeof tableLayout>;

/** A document of the index. `stamp` names what the index holds of it. */
export interface Stamped {
  tree: string;
  path: string;
  stamp: string;
}

function tableLayout({ embedders, fields }: Pick<LanceStoreOptions, "embedders" | "fields">) {
  return {
    rowsName: documentsTableName(embedders),
    fields: checkFields(fields),
    spaces: embedders.map(({ id, dimension }) => ({ id, dimension, column: vectorColumn(id) })),
  };
}

/**
 * A search for these words. Each quoted run is a phrase every match must hold, and the other
 * words raise its score. Undefined when there is no word to look for.
 */
function fullText(text: string, lancedb: typeof Lance): Lance.FullTextQuery | undefined {
  const { phrases, words: rest } = queryText(text);
  const { BooleanQuery, MatchQuery, Occur, PhraseQuery } = lancedb;
  const told = tellingWords(rest);
  const words = told ? new MatchQuery(told, "_searchText") : undefined;
  if (phrases.length === 0) return words;
  return new BooleanQuery([
    ...phrases.map((p): [Lance.Occur, Lance.FullTextQuery] => [
      Occur.Must,
      new PhraseQuery(plainWords(p), "_searchText"),
    ]),
    ...(words ? ([[Occur.Should, words]] as [Lance.Occur, Lance.FullTextQuery][]) : []),
  ]);
}

/** The rows a compacted fragment aims for. A small write rewrites fragments below it, not the table. */
const FRAGMENT_ROWS = 8192;
/** How long a replaced version stays on disk, for the reads still using it. */
const KEEP_VERSIONS_MS = 2 * 60_000;
const FORGET_BATCH = 256;
/** The files with removed rows that one step of a removal writes again. */
const REWRITE_FILES = 32;
/** One step of taking removed rows out of a table's files. */
type Rework = { files: string[] } | { index: string; column: string } | { settle: true };
/** How long the vectors a rebuild needs again are kept for one that never ends. */
const REBUILD_MS = 24 * 60 * 60_000;
/** Where a folder keeps the documents of requests that wait in its ledger, as they were sent. */
export const QUEUE_FOLDER = "queue";
/** Writes rows by their key, and with `replaces` deletes the others it matches in the same commit. */
const merge = (t: Lance.Table, on: string | string[], replaces?: string) => {
  const builder = t.mergeInsert(on).whenMatchedUpdateAll().whenNotMatchedInsertAll();
  return replaces === undefined
    ? builder
    : builder.whenNotMatchedBySourceDelete({ where: replaces });
};

/** About the bytes a record adds to the table: its words twice, and four for each number of a vector. */
const sizeOf = (record: Record<string, unknown>) =>
  Object.values(record).reduce<number>(
    (sum, value) =>
      sum +
      (typeof value === "string"
        ? 2 * value.length
        : value instanceof Float32Array || Array.isArray(value)
          ? 4 * value.length
          : 8),
    0,
  );
const sizeOfAll = (records: Record<string, unknown>[]) =>
  records.reduce((sum, record) => sum + sizeOf(record), 0);

const pathsWhere = (tree: string, paths: string[]) =>
  `tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`;

/** Documents by collection, as many at a time as a filter names. */
export function* pagesOf(all: Map<string, string[]>): Iterable<{ tree: string; paths: string[] }> {
  for (const [tree, paths] of all)
    for (let i = 0; i < paths.length; i += FORGET_BATCH)
      yield { tree, paths: paths.slice(i, i + FORGET_BATCH) };
}

/** 16 bytes that tell values apart, as a string of as many characters. */
const digest = (values: unknown[]) =>
  createHash("sha256").update(JSON.stringify(values)).digest().toString("latin1", 0, 16);

const MEDIA_KINDS: readonly string[] = ["image", "audio", "video"];

/**
 * The vectors a column holds before it gets a vector index. A search compares fewer than this one
 * by one, which is as fast.
 */
const VECTOR_INDEX_ROWS = 10_000;
/**
 * How many times the limit a search through a vector index takes from it, to compare again by their
 * whole vectors. The index holds each vector in a few bits, which alone would misplace some and
 * give no true score. With 3, a search found at least 99.85% of the same first rows as comparing
 * every vector in each case of docs/bench.md (Vector index), text questions against image vectors
 * included; 2 lost a few among near copies of one text.
 */
const REFINE_FACTOR = 3;
/**
 * The fewest rows a search through a vector index compares again by their whole vectors, however
 * few it asks for: the index's estimate skips a true row now and then, and the more rows it is
 * asked for, the less often.
 */
const LEAST_REFINED = 100;

/** How many names are read at first of rows that score the same: what one ranking reads at most, and one. */
const TIED_ROWS = 10_001;

/** The columns of a `RowName`. */
const NAME_COLUMNS = ["key", "tree", "id", "path", "view", "viewKind"] as const;

/** Each write to a folder adds a part to a vector index. A search reads them all, so past this many it is built again. */
const INDEX_PARTS = 32;

/** The rows that may always wait outside an index, however small it is. */
const WAITING_ROWS = 1000;

/**
 * Whether an index has fallen behind: the rows outside it pass a share of those in it. Searches
 * compare those rows one by one, so they are found all the same.
 */
const behind = (
  stats: { numIndexedRows: number; numUnindexedRows: number },
  waiting = WAITING_ROWS,
  share = 1 / 4,
) => stats.numUnindexedRows > Math.max(waiting, stats.numIndexedRows * share);

/** Whether a filter names the rows it wants, so few that comparing each is fastest. */
const named = (filter: FilterTerm[] = []) =>
  filter.some(
    ({ field, op }) => ["id", "key", "sha256"].includes(field) && (op === "=" || op === "in"),
  );

/**
 * Compacts the table in `folder`, brings its indexes up to date and deletes the versions made before
 * `replacedBefore`. With `lazily`, only once the rows outside the first index pass a quarter of
 * those in it, so many small writes rewrite an amount of data proportional to the table; until then
 * the versions go when they take a quarter of what the table does.
 */
async function compact(
  t: Lance.Table,
  folder: string,
  replacedBefore: number,
  lazily = false,
): Promise<void> {
  if (lazily) {
    const [index] = await t.listIndices();
    const stats = index && (await t.indexStats(index.name));
    if (stats && !behind(stats)) {
      // Each deletion also takes the new rows into the indexes, so it waits for enough to delete.
      const { totalBytes } = await t.stats();
      if ((await folderBytes(folder)) > 1.25 * totalBytes) await pruneTable(t, replacedBefore);
      return;
    }
  }
  await pastNoVectors(t, () =>
    t.optimize({
      cleanupOlderThan: new Date(replacedBefore),
      compactionOptions: { targetRowsPerFragment: FRAGMENT_ROWS },
    }),
  );
}

/**
 * LanceDB can fail to add rows to a vector index when none of them has a vector: it looks for a
 * temporary file it did not write. The upkeep then runs again with one such row among them.
 */
async function pastNoVectors(t: Lance.Table, upkeep: () => Promise<unknown>): Promise<void> {
  try {
    await upkeep();
  } catch (error) {
    if (!foundNoVectors(error)) throw error;
    for (const { columns } of await t.listIndices())
      if (columns[0]!.startsWith(VECTOR_COLUMN_PREFIX)) await touchVector(t, columns[0]!);
    await upkeep();
  }
}

const foundNoVectors = (error: unknown) =>
  error instanceof Error && /Not found: .*[\\/]ivf_\d+\.lance/.test(error.message);

/** Writes one row again that has a vector, so the rows the index has yet to cover include one. */
async function touchVector(t: Lance.Table, column: string): Promise<void> {
  const [row] = await t
    .query()
    .where(`${column} IS NOT NULL`)
    .withRowId()
    .select(["key"])
    .limit(1)
    .toArray();
  if (row) await t.update({ where: `_rowid = ${row._rowid}`, valuesSql: { key: "key" } });
}

const present = (v: unknown) => v !== null && v !== undefined;

/** A column's value, a list as an array. */
const plainValue = (v: unknown): unknown =>
  typeof v === "object" && v !== null ? Array.from(v as Iterable<unknown>) : v;

/** Why a store that another took over from confirms nothing. */
export const retired = () =>
  new GroveIndexError("unavailable", "The server changed its embedders meanwhile.", {
    hint: "Send it again: what is there already is not written twice.",
  });

/** What the key and the view of a part of a clip end with, when an embedder's job cut it. */
export const SEGMENT = /#s\d+\.\d+$/;

const vectorColumns = async (t: Lance.Table) =>
  (await t.schema()).fields
    .map(({ name }) => name)
    .filter((name) => name.startsWith(VECTOR_COLUMN_PREFIX));

/**
 * The rows that may wait outside a folder's text index. A search compares them one by one, so
 * they are found all the same; past this many the upkeep takes them in. Each one costs a search of
 * three words about 0.12 ms of a processor, and taking 500 in costs what 2 to 7 such searches do.
 */
const UNINDEXED_ROWS = 500;
/**
 * In a large table this share of its rows may wait: taking rows in writes the text index and those
 * of the fields whole, so a fixed number would write them more often the larger they are.
 */
const UNINDEXED_SHARE = 0.005;
/** What SQLite's file beside the ledger grows to before it is folded in: 1,000 pages of 4 KiB. */
const LEDGER_ROOM = 4 * 1024 * 1024;
/** How often the deletion of replaced files is tried again when a save comes between. */
const PRUNE_ROUNDS = 20;
/** How often a save that lost a commit to the upkeep is committed again. LanceDB lets the save win. */
const CONFLICT_TRIES = 5;

const isConflict = (error: unknown) =>
  error instanceof Error &&
  /Retryable commit conflict|preempted by concurrent/i.test(error.message);

/** The ledger's facts of a folder: the tables it has, and the ones a reset is dropping. */
const HAS = "has:";
const DROPPING = "dropping:";

/** A refresh met a removal made after it began: it cannot tell what that removed, so it begins again. */
class Overtaken extends Error {}
/** A write that has no number yet found something to write. */
class Unnumbered extends Error {}

/** The numbers a save's rows carry: one for all, or one for each document of a step. */
type Numbering = { seq: number; seqs?: Map<string, number>; strict: boolean };

/**
 * The folder's upkeep lock as one call holds it, or nothing while that call gives it up. It is
 * never kept on the store: another call there would go on under a lock that is not its own.
 */
interface Turn {
  held: Held | undefined;
}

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
const fullDisk = (dir: string, free: number, needed: number) =>
  new GroveIndexError("disk_full", `The disk of the index folder ${dir} is almost full.`, {
    hint: "Free some space or grow the disk, then send the documents again. Searches and removals go on.",
    details: { path: dir, freeBytes: free, neededBytes: needed },
  });

const cacheRecords = (embedder: string, vectors: CachedVector[]): CacheRecord[] =>
  vectors.map(({ sha256, view, vec }) => ({ sha256, view, embedder, vec }));

/** The collection's part of a cached vector's key. */
const cacheOwner = (embedder: string) => /^\/[^/]*\//.exec(embedder)?.[0] ?? "";

/** Whether these removals name one of these cached vectors as a vector to erase. */
function namesOne(removals: Removal[], cached: CacheRecord[]): boolean {
  if (removals.some(({ unused }) => unused)) return true;
  const names = new Set(removals.flatMap(({ vectors }) => vectors));
  return (
    names.size > 0 &&
    cached.some(({ embedder, vec }) => names.has(cacheOwner(embedder) + fingerprint(vec)))
  );
}

/**
 * Deletes the versions made before `cutoff`, and merges no files. With `alone`, also the files that
 * no version names, which a write that was cut off leaves: the caller is then the only writer.
 */
async function pruneTable(t: Lance.Table, cutoff: number, alone = false): Promise<void> {
  await pastNoVectors(t, () =>
    t.optimize({
      cleanupOlderThan: new Date(cutoff),
      deleteUnverified: alone,
      // No fragment is this small, so none is merged.
      compactionOptions: { targetRowsPerFragment: 1, maxSourceRows: 1 },
    }),
  );
}

export class LanceStore implements Store {
  readonly pendingHashes: NonNullable<Store["pendingHashes"]> = new WeakMap();
  readonly dir: string;
  private readonly m: LanceModules;
  readonly layout: ReturnType<typeof tableLayout>;
  private db: Lance.Connection | undefined;
  private tables = new Map<string, Lance.Table>();
  /**
   * The collections known to live in this store's tables: they hold documents, or a rebuild has
   * begun to fill them. Every write asks.
   */
  readonly settled = new Set<string>();
  private readonly options: Pick<LanceStoreOptions, "lockTimeoutMs" | "freeBytes">;
  private readonly given: LanceStoreOptions;

  /** The folder's copy in a bucket, when this program publishes it. */
  copy?: FolderCopy;

  /** Has this program publish the folder's copy in a bucket. */
  async publishTo(settings: CopySettings): Promise<void> {
    const { FolderCopy } = await import("./folder-copy.ts");
    // A copy that is damaged itself does not end the start: `warm` then says so.
    const ledger = await (this.unproven ? this.bare() : this.ledger(true));
    this.copy = await FolderCopy.open(this.dir, ledger, settings, (versions) =>
      this.show(versions),
    );
  }

  /**
   * Where a save waits for the folder's copy: the version of each table that the copy holds. A
   * search reads these, so it never shows what a lost disk would take away again.
   */
  private pins?: Map<string, number>;
  /** The handles searches read through, each at the version it was last moved to. */
  private readonly shown = new Map<
    string,
    { t: Lance.Table; version?: number; moving: Promise<void> }
  >();
  private readonly showing = new AsyncLocalStorage<true>();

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
  private readonly reads = new Map<Promise<void>, Map<string, number>>();

  /** The table at the version the copy holds, or nothing when the copy does not hold it. */
  private async shownTable(name: string): Promise<Lance.Table | undefined> {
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
   * by when a version was made, not by when it was replaced.
   */
  private async staying(name: string, t: Lance.Table, cutoff: number) {
    // Before the versions are listed: a search that begins later reads these or newer ones. Of a
    // table that the copy does not hold yet, every version stays.
    const read = this.pins ? [this.pins.get(name) ?? 0] : [];
    for (const held of this.reads.values()) read.push(...[held.get(name) ?? []].flat());
    const versions = (await t.listVersions())
      .map(({ version, timestamp }) => ({ version, at: timestamp.getTime() }))
      .sort((a, b) => a.version - b.version);
    const inPlace = versions.findLast(({ at }) => at <= cutoff)?.version ?? 0;
    const first = Math.min(inPlace, ...read);
    // The clock may have been set back between two versions, and a second less keeps those made in
    // the same moment.
    const times = versions.filter(({ version }) => version >= first).map(({ at }) => at);
    return { versions, first, before: Math.max(0, Math.min(...times) - 1000) };
  }

  private book?: Promise<Ledger>;

  /**
   * The folder's ledger. A read of a folder that has none yet gets nothing and makes nothing; a
   * write makes it, and a ledger that is new beside documents goes on from their numbers.
   */
  async ledger(write: true): Promise<Ledger>;
  async ledger(write?: boolean): Promise<Ledger | undefined>;
  async ledger(write = false): Promise<Ledger | undefined> {
    if (!this.book && !write && !existsSync(join(this.dir, "ledger.db"))) return undefined;
    // Whoever asks first, the ledger goes on from the newest rows.
    this.book ??= this.showing.exit(async () => {
      const book = await this.bare();
      this.opening = true;
      try {
        book.atLeast(await this.highestSeq());
        return book;
      } finally {
        this.opening = false;
      }
    });
    this.book.catch(() => {
      this.book = undefined;
    });
    return this.book;
  }

  private opened?: Promise<Ledger>;
  /** The same, once it is open. */
  private open?: Ledger;

  /** The ledger before the documents are read, for what must work in a folder with damage. */
  private bare(): Promise<Ledger> {
    this.opened ??= (async () => {
      await mkdir(this.dir, { recursive: true });
      await refuseNetworkDrive(this.dir);
      if (this.closed) throw new GroveIndexError("unavailable", "The index was closed.");
      // It would be an index of its own in the folder of a server that stands by.
      if (!existsSync(join(this.dir, "ledger.db")) && existsSync(join(this.dir, FOLLOWING)))
        throw notWriter();
      return (this.open = new Ledger(this.dir));
    })();
    this.opened.catch(() => {
      this.opened = undefined;
    });
    return this.opened;
  }

  /** Whether the ledger is being opened, which reads the documents table. */
  private opening = false;

  /**
   * Whether the folder has had this table since its last reset. Then a missing one is damage: its
   * documents are lost, and nothing dropped it on purpose.
   */
  private async has(name: string): Promise<boolean> {
    if (name !== this.layout.rowsName || this.opening) return false;
    return (await this.ledger())?.facts(HAS).includes(name) ?? false;
  }

  /** Whether a reset is dropping this table, or was killed while it did. */
  private async dropping(name: string): Promise<boolean> {
    if (!existsSync(join(this.dir, "ledger.db"))) return false;
    return (await this.bare()).facts(DROPPING).includes(name);
  }

  /** Finishes the drop of tables that a reset was killed in. Called with the step lock held. */
  private async finishDrops(): Promise<void> {
    if (!existsSync(join(this.dir, "ledger.db"))) return;
    const ledger = await this.bare();
    if (!ledger.facts(DROPPING).length) return;
    await this.quiet(async () => {
      const names = ledger.facts(DROPPING);
      for (const name of names) {
        this.tables.delete(name);
        this.unshow(name);
        await rm(join(this.dir, `${name}.lance`), { recursive: true, force: true });
      }
      await syncFolders(this.dir, this.dir);
      this.db = undefined;
      ledger.write(() => {
        for (const name of names) ledger.fact(DROPPING + name, false);
        ledger.dropped(names);
      });
    });
  }

  /**
   * A table that is dropped is shown by no search from then on. Like every table the store lets
   * go of while it runs, it is not closed: LanceDB refuses to close a table that a search reads.
   */
  private unshow(name: string) {
    this.pins?.delete(name);
    this.shown.delete(name);
  }

  private async highestSeq(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    let highest = 0;
    if (t)
      for await (const batch of t.query().where("_seq IS NOT NULL").select(["_seq"]))
        for (const seq of batch.getChild("_seq")!) highest = Math.max(highest, seq as number);
    return highest;
  }

  /** How long a write waits for another program's step, in milliseconds. */
  get lockTimeoutMs(): number {
    return this.options.lockTimeoutMs ?? 60_000;
  }

  /** Waits for a lock of the folder, no longer than the running call may. */
  private waited(name: "step" | "upkeep", signal = endSignal()): Promise<Held> {
    return lock(this.dir, name, { timeoutMs: this.lockTimeoutMs, signal });
  }

  /** The step lock this store holds. Two while a long write breathes and the upkeep has it. */
  private readonly slots: { held: Held }[] = [];

  private get slot(): { held: Held } | undefined {
    return this.slots.at(-1);
  }

  /**
   * Takes the folder's step lock, which the operating system holds: one program writes at a time,
   * and a killed one frees it at once. Fails with `store_locked` after the lock timeout.
   */
  async hold(o: { signal?: AbortSignal } = {}): Promise<{ release(): Promise<void> }> {
    await mkdir(this.dir, { recursive: true });
    const held = this.took(await staged("lock", () => this.waited("step", o.signal)));
    try {
      await this.finishDrops();
    } catch (error) {
      await held.release();
      throw error;
    }
    return held;
  }

  /**
   * A read of the index without the step lock: a search, or what a save, a patch or a removal
   * reads before it is queued. A reset or a rebuild drops tables under that lock, and a read can
   * fail on them: it is made once more when the lock is free, and again for each reset that began
   * since. A read that fails with no reset in between fails.
   */
  async steady<T>(read: () => Promise<T>): Promise<T> {
    for (let resets: number | undefined; ; ) {
      try {
        return await read();
      } catch (error) {
        if (error instanceof GroveIndexError) throw error;
        // A folder that is refused, or that nothing was saved to, is left as it is: no ledger is
        // made in it.
        const ledger = await this.ledger();
        if (!ledger || resets === ledger.resets()) throw error;
        await (await this.hold()).release();
        resets = ledger.resets();
      }
    }
  }

  /** As `hold`, or nothing when another program holds the lock or waits for it. */
  async tryHold(): Promise<{ release(): Promise<void> } | undefined> {
    await mkdir(this.dir, { recursive: true });
    const held = tryLock(this.dir, "step");
    return held && this.took(held);
  }

  private took(held: Held) {
    const slot = { held };
    this.slots.push(slot);
    return {
      release: async () => {
        const at = this.slots.indexOf(slot);
        if (at >= 0) this.slots.splice(at, 1);
        slot.held.release();
      },
    };
  }

  /** Between two batches of a long write: lets a program that waits for the lock take its step. */
  async breathe(): Promise<void> {
    const { slot } = this;
    if (!slot) return;
    slot.held.release();
    // Nothing is held while it waits.
    slot.held = { release() {} };
    slot.held = await this.waited("step");
  }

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

  /** Runs a step's commit: each document's rows carry the number the ledger gave its work. */
  stamped<T>(seqs: Map<string, number>, work: () => Promise<T>): Promise<T> {
    return this.numbering.run({ seq: Math.max(0, ...seqs.values()), seqs, strict: false }, work);
  }

  /** The store of another folder, with the embedders and fields of this one. */
  like(dir: string): LanceStore {
    return new LanceStore(dir, this.m, this.given);
  }

  /** The name of the table that holds the documents. */
  get documentsTable(): string {
    return this.layout.rowsName;
  }

  /** Whether searches of this folder read this store's table, and not one of other embedders. */
  async counts(name = this.documentsTable): Promise<boolean> {
    return ((await this.recorded())?.table ?? this.documentsTable) === name;
  }

  /** Every document of every collection, with the number of the save that wrote it. */
  async *everyDocument(): AsyncGenerator<{ collection: string; id: string; seq: number }> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return;
    const rows = t.query().where("_row = 'document'").select(["tree", "path", "_seq"]);
    for await (const batch of rows)
      for (const { tree, path, _seq } of batch)
        yield { collection: tree, id: path, seq: _seq ?? 0 };
  }

  /** The number of the save that wrote each of these documents, for those the index holds. */
  async storedSeqs(tree: string, paths: string[]): Promise<Map<string, number>> {
    const stored = new Map<string, number>();
    const t = paths.length ? await this.table(this.layout.rowsName, "read") : undefined;
    for (let i = 0; t && i < paths.length; i += FORGET_BATCH) {
      const keys = paths.slice(i, i + FORGET_BATCH).map((path) => documentKey(tree, path));
      const rows = await t
        .query()
        .where(`key IN (${sqlList(keys)})`)
        .select(["path", "_seq"])
        .toArray();
      // A row without a number is older than any number.
      for (const row of rows) stored.set(row.path, row._seq ?? 0);
    }
    return stored;
  }

  /** These documents as the index holds them, each with the number of the save that wrote it. */
  async heldDocuments(
    tree: string,
    paths: string[],
  ): Promise<Map<string, { source: SourceRow; seq: number }>> {
    const held = new Map<string, { source: SourceRow; seq: number }>();
    const name = this.layout.rowsName;
    const t = paths.length ? await this.table(name, "read") : undefined;
    const reads = t && (await this.readsOf(name, t));
    for (let i = 0; reads && i < paths.length; i += FORGET_BATCH) {
      checkDeadline();
      const keys = paths.slice(i, i + FORGET_BATCH).map((path) => documentKey(tree, path));
      const found = await reads.held.get(reads.version, keys, async (keys) => {
        const rows = await t
          .query()
          .where(`key IN (${sqlList(keys)})`)
          .select(["key", ...SOURCE_COLUMNS, "_seq"])
          .toArray();
        // A row without a number is older than any number.
        return new Map(rows.map((row) => [row.key, { source: toSource(row), seq: row._seq ?? 0 }]));
      });
      // Each caller has its own: what is kept is as the table has it.
      for (const { source, seq } of found.values())
        held.set(source.path, { source: { ...source }, seq });
    }
    return held;
  }

  /** The bytes of the documents table, its indexes included, and of its indexes, as last measured. */
  private usage?: { table: number; indexes: number };

  /** What is in use, without the replaced files that wait to go. */
  private async measured() {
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

  private free(): Promise<number> {
    return (this.options.freeBytes ?? freeBytes)(this.dir);
  }

  /**
   * Refuses a save of `bytes` with `disk_full` when the disk has no room for it beside the ledger
   * and what erasing a removal needs: the indexes are written again whole. A removal is never
   * refused.
   */
  async room(bytes: number): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    // Media that was sent and that no job came to name makes way first.
    const { withRoom } = await import("./parts.ts");
    await staged("room", () => withRoom(this.dir, () => this.roomNow(bytes)));
  }

  /** As `room`, of the disk as it is. */
  async roomNow(bytes: number): Promise<void> {
    const needed = bytes + LEDGER_ROOM + (await this.measured()).indexes;
    const free = await this.free();
    this.short = free < needed;
    if (!this.short) return;
    // What is replaced makes room, now or once it has waited long enough.
    this.upkeepSoon();
    this.tendLater();
    throw fullDisk(this.dir, free, needed);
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

  private constructor(dir: string, m: LanceModules, options: LanceStoreOptions) {
    this.dir = dir;
    this.m = m;
    const origin = {
      embedders: options.embedders.map(({ id, revision, dimension }) => ({
        id,
        revision,
        dimension,
      })),
      fields: options.fields,
    };
    this.layout = tableLayout(origin);
    this.given = options;
    this.options = { lockTimeoutMs: options.lockTimeoutMs, freeBytes: options.freeBytes };
  }

  /**
   * Opens the store at `dir` without writing. On darwin-x64 it refuses with
   * `platform_unsupported` before LanceDB is imported.
   */
  static async open(dir: string, options: LanceStoreOptions): Promise<LanceStore> {
    if (existsSync(join(dir, ADOPTING)))
      throw new GroveIndexError(
        "store_settings_invalid",
        `The folder ${dir} was not taken over completely: the adopt command ended early.`,
        { hint: "Run `gidx adopt` on the folder again." },
      );
    assertSupportedPlatform(options.platform);
    const { length } = resolve(dir);
    if ((options.platform ?? process).platform === "win32" && length > WINDOWS_FOLDER)
      throw new GroveIndexError(
        "store_settings_invalid",
        `The path of the index folder has ${length} characters, and Windows allows it ${WINDOWS_FOLDER}: ${resolve(dir)}`,
        {
          hint: "Keep the index in a folder with a shorter path.",
          details: { length, limit: WINDOWS_FOLDER },
        },
      );
    checkFields(options.fields);
    const m = await (options.importLance ?? importLanceDefault)();
    return new LanceStore(dir, m, options);
  }

  /**
   * Lets go of every open table: the next read opens what the folder holds then. LanceDB's caches
   * go too. They know a file by its path, and a new table has files of the old one's names, such
   * as its first versions.
   */
  reopen(): void {
    // Not closed: a read that is under way ends on the table it holds, and LanceDB refuses to
    // close a table in use. A table is freed when the last read lets go of it. The lists are new
    // ones: a read that is opening a table puts it in the list it began with.
    this.tables = new Map();
    this.stored = new WeakMap();
    this.formatRead = undefined;
    this.db = undefined;
    this.usage = undefined;
    shared = undefined;
  }

  private schemas(name: string, layout = this.layout): Arrow.Schema {
    const { Schema, Field, Utf8, Float32, Float64, FixedSizeList, List } = this.m.arrow;
    const str = (n: string, nullable = true) => new Field(n, new Utf8(), nullable);
    const vec = (n: string, dimension: number) =>
      new Field(n, new FixedSizeList(dimension, new Field("item", new Float32(), true)), true);
    if (name === layout.rowsName) {
      // Only a part has the columns after these, and the table holds other rows too.
      return new Schema([
        str("key", false),
        ...RECORD_COLUMNS.slice(0, -1).map((n, i) => str(n, i > 0)),
        new Field("_seq", new Float64(), true),
        str("tree"),
        str("id"),
        str("uri"),
        str("path"),
        str("sha256"),
        str("view"),
        str("viewKind"),
        str("viewAnchor"),
        str("text"),
        str("_searchText"),
        str("provenance"),
        str("metadata"),
        ...Object.entries(layout.fields).map(([n, type]) =>
          type === "number"
            ? new Field(n, new Float64(), true)
            : type === "strings"
              ? new Field(n, new List(new Field("item", new Utf8(), true)), true)
              : str(n),
        ),
        ...layout.spaces.map((s) => vec(s.column, s.dimension)),
      ]);
    }
    if (name === "vectors") {
      return new Schema([
        str("sha256", false),
        str("view", false),
        str("embedder", false),
        new Field("vec", new List(new Field("item", new Float32(), true)), false),
      ]);
    }
    throw new Error("Unknown Lance table layout");
  }

  async ready(): Promise<boolean> {
    try {
      await (await opendir(this.dir)).close();
      return true;
    } catch {
      return false;
    }
  }

  async warm(signal?: AbortSignal): Promise<void> {
    if (this.unproven) await this.prove();
    for (const name of [this.layout.rowsName, "vectors"]) {
      checkDeadline();
      signal?.throwIfAborted();
      await this.table(name, "read");
    }
    // Only a faster start: a search reads what is missing itself, and says so if it cannot.
    await this.prewarm().catch(() => {});
  }

  /** Keeps the parts among the rows `where` matches: a folder's table holds other rows too. */
  private parts(where?: string): string | undefined {
    return where ? `${PARTS} AND (${where})` : PARTS;
  }

  /** How many parts of documents the rows hold, or how many of them `where` leaves. */
  private countParts(t: Lance.Table, where?: string): Promise<number> {
    return t.countRows(this.parts(where));
  }

  /** The files of the indexes a search ranks with, when they were last loaded. */
  indexBytes?: { text: number; vectors: number };

  /**
   * Loads the indexes a search ranks with into LanceDB's cache, the text's first. One that does not
   * fit beside those before it is left out, as loading it would push them out again.
   */
  private async prewarm(): Promise<void> {
    const name = this.layout.rowsName;
    if (!(await this.table(name, "read"))) return;
    // Its own handle: a write moves or closes the shared one.
    const t = await (await this.connection()).openTable(name);
    try {
      const vectors = this.layout.spaces.map((s) => s.column);
      const indices = (await t.listIndices()).filter(
        ({ columns: [column] }) => column === "_searchText" || vectors.includes(column!),
      );
      const text = ({ columns }: Lance.IndexConfig) => columns[0] === "_searchText";
      const bytes = (of: Lance.IndexConfig[]) => of.reduce((n, i) => n + (i.sizeBytes ?? 0), 0);
      this.indexBytes = {
        text: bytes(indices.filter(text)),
        vectors: bytes(indices.filter((i) => !text(i))),
      };
      let left = indexCacheLimit();
      for (const index of indices.sort((a, b) => Number(text(b)) - Number(text(a)))) {
        const size = index.sizeBytes ?? 0;
        if (size > left) continue;
        left -= size;
        checkDeadline();
        await t.prewarmIndex(index.name);
      }
    } finally {
      t.close();
    }
  }

  private async connection(): Promise<Lance.Connection> {
    checkDeadline();
    const { lancedb } = this.m;
    if (this.db) return this.db;
    const { tables } = this;
    const db = await connectFolder(lancedb, this.dir, sharedSession(lancedb));
    // The tables can have been replaced meanwhile: the next call then connects afresh.
    if (tables === this.tables) this.db = db;
    checkDeadline();
    return db;
  }

  format(): Promise<IndexFormat | undefined> {
    return this.guard("read");
  }

  /** The folder's format record as last read, and whether it named this program as the writer. */
  private formatRead?: { version: string; record: IndexFormat; written: boolean };

  /** What was read of each open table: documents by key, and the text of its records. */
  private readonly tableReads = new WeakMap<
    Lance.Table,
    { held: TableReads<{ source: SourceRow; seq: number }>; records: TableReads<string> }
  >();

  /** What was read of this table, with the version that a read of it sees from here on. */
  private async readsOf(name: string, t: Lance.Table) {
    let kept = this.tableReads.get(t);
    if (!kept)
      this.tableReads.set(t, (kept = { held: new TableReads(), records: new TableReads() }));
    // A table that searches see at the copy's version stands at it.
    const shown = this.shown.get(name)?.t === t;
    return { ...kept, version: await versionRead(t, shown ? undefined : this.folderOf(name)) };
  }

  /** The record that a documents table holds under this key, as text. */
  private async recordIn(name: string, t: Lance.Table, key: string): Promise<string | undefined> {
    const { records, version } = await this.readsOf(name, t);
    checkDeadline();
    const found = await records.get(version, [key], async () => {
      const [row] = await t
        .query()
        .where(`key = ${sqlString(key)}`)
        .select(["_record"])
        .toArray();
      return new Map(row ? [[key, row._record as string]] : []);
    });
    return found.get(key);
  }

  private async guard(mode: Mode): Promise<IndexFormat | undefined> {
    // Listing local tables through a connection would create a missing root on read.
    const names = (
      await readdir(this.dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      })
    )
      .filter((entry) => entry.isDirectory() && entry.name.endsWith(".lance"))
      .map((entry) => entry.name.slice(0, -6));
    if (names.includes(FORMAT_TABLE)) {
      const { tables } = this;
      // Every table a call opens asks. The record is read again once its table has a new version.
      const at = (t: Lance.Table) => versionRead(t, this.folderOf(FORMAT_TABLE));
      const open = tables.get(FORMAT_TABLE);
      let version = open && (await at(open).catch(() => undefined));
      const known = this.formatRead;
      if (known && known.version === version && (known.written || mode === "read"))
        return { ...known.record };
      const writing = mode !== "read";
      const record = await checkFormat(await this.connection(), writing, tables, async (t) => {
        version = await at(t);
      });
      if (version && tables === this.tables)
        this.formatRead = { version, record: { ...record }, written: writing };
      return record;
    }
    this.tables.delete(FORMAT_TABLE);
    if (names.length) throw unsupportedFormat();
    if (mode !== "write") return undefined;

    // Lance creates a visible directory before committing its first manifest. Publish both
    // together so concurrent readers see either a new root or a complete format record.
    this.db = undefined;
    await mkdir(this.dir, { recursive: true });
    const staging = await mkdtemp(join(this.dir, ".format-"));
    try {
      const db = await connectFolder(this.m.lancedb, staging, sharedSession(this.m.lancedb));
      let record: IndexFormat;
      try {
        record = await initializeFormat(db);
      } finally {
        db.close();
      }
      const folder = `${FORMAT_TABLE}.lance`;
      await rename(join(staging, folder), join(this.dir, folder));
      // The store's folder can be new, and those above it.
      await syncFolders(this.dir);
      return record;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * The table, or undefined when it is missing in read mode. A table folder without
   * `_versions` (found by stat), or a store folder deleted under an open handle, means rebuild:
   * a writer recreates the table. That forgets the rows' documents with them, so the next
   * freshness pass re-adds every file.
   */
  private async table(
    name: string,
    mode: Mode,
    layout = this.layout,
  ): Promise<Lance.Table | undefined> {
    checkDeadline();
    if (mode === "read" && this.pins && this.showing.getStore()) return this.shownTable(name);
    await this.guard(mode);
    const folder = join(this.dir, `${name}.lance`);
    const files = (part: string) => readdir(join(folder, part)).catch(() => undefined);
    // LanceDB makes the folder of a new table's versions before the first of them. Until that is
    // there, for a moment or for good after a kill, there is no table. Rows come after it, so rows
    // beside an empty folder of versions are damage, which opening the table reports, unless a
    // reset is dropping the table.
    const versions = await files("_versions");
    const present =
      versions !== undefined &&
      (versions.some((file) => /^\w+\.manifest$/.test(file)) ||
        (!!(await files("data"))?.length && !(await this.dropping(name))));
    checkDeadline();
    if (present) {
      const open = this.tables.get(name);
      if (open) return open;
      return this.openTable(name);
    }
    this.tables.delete(name);
    // A table the folder has had and no reset dropped, as LanceDB says of one it cannot find:
    // reported as damage when it is gone altogether or has no version left. One that lost the
    // folder of its versions is made again, unless a copy in a bucket would get the empty table.
    if (
      (await this.has(name)) &&
      (versions !== undefined || !existsSync(folder) || (await this.bare()).copied())
    )
      throw new Error(`Not found: ${folder}/_versions`);
    if (mode !== "write") return undefined;
    // For a copy of the folder: a table of this name that it holds is another one.
    (await this.bare()).dropped([name]);
    await rm(folder, { recursive: true, force: true });
    // The removed tables are gone from the disk before new ones take their place.
    await syncFolders(this.dir, this.dir);
    // A deleted store folder leaves the connection pointing at nothing; connect afresh.
    this.db = undefined;
    const t = await (await this.connection()).createEmptyTable(name, this.schemas(name, layout), {
      mode: "overwrite",
    });
    // Two merges that overlap can then never leave one key twice.
    if (name === layout.rowsName) await t.setUnenforcedPrimaryKey("key");
    this.tables.set(name, t);
    return t;
  }

  private async openTable(name: string): Promise<Lance.Table> {
    const { tables } = this;
    const t = await (await this.connection()).openTable(name);
    // A field declared with another type is refused before anything is written.
    if (name === this.layout.rowsName)
      await this.missing(t).catch((error) => {
        t.close();
        throw error;
      });
    // Another read can have opened it meanwhile.
    const other = tables.get(name);
    if (other) t.close();
    else tables.set(name, t);
    return other ?? t;
  }

  private scalarColumns(name: string, layout = this.layout): string[] {
    if (name === layout.rowsName)
      return ["tree", "key", "id", "uri", "path", "sha256", "viewKind", "_row", "_origin"];
    if (name === "vectors") return ["embedder", "sha256"];
    return [];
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

  private get pending(): Changes | undefined {
    const changes = this.saving.getStore();
    return changes?.closed ? undefined : changes;
  }

  /** Adds to the open save's changes, or commits these alone. */
  private async change(add: (changes: Changes) => void | Promise<void>): Promise<void> {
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
  private async commit(changes = this.pending): Promise<void> {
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
      await staged("cache", () => this.mergeInto("vectors", cached));
    }
    if (changes.empty && !removals.length) return;
    const ledger = await this.ledger(true);
    const numbers = this.numbering.getStore();
    if (numbers?.strict) await this.yieldToNewer(changes, numbers.seq, ledger);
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
    // What a removal writes, such as the record that a sync ends with, goes through on a full disk.
    if (cached.length || records.some(({ _row }) => _row === "part" || _row === "document"))
      await this.room(sizeOfAll(records) + sizeOfAll(cached));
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
      cache && staged("cache", () => this.mergeRows(cache, "vectors", cached)),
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
  private async wholeRows(t: Lance.Table, records: Record<string, unknown>[]) {
    const schema = await t.schema();
    const blank = Object.fromEntries(schema.fields.map((field) => [field.name, null]));
    const whole = records.map((record) => ({ ...blank, ...record }));
    return arrowTable(this.m.lancedb, whole, schema);
  }

  /** What a documents table has before rows are written to it. */
  private async beforeRows(t: Lance.Table, ledger: Ledger, layout = this.layout): Promise<void> {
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
  private async takesOut(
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

  private vectorIndex(): Lance.Index {
    return this.m.lancedb.Index.ivfRq({ distanceType: "cosine", numBits: 5 });
  }

  /** The vector columns of the rows that are due an index: a first one, or one built again. */
  private async vectorsDue(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const least = VECTOR_INDEX_ROWS;
    if ((await this.countParts(t)) < least) return [];
    const indices = await t.listIndices();
    const due: string[] = [];
    for (const { column } of layout.spaces) {
      const index = indices.find((i) => i.columns.includes(column));
      const stats = index && (await t.indexStats(index.name));
      if (
        stats
          ? (stats.numIndices ?? 1) > INDEX_PARTS || behind(stats)
          : // `IS NOT NULL` on the column itself takes seconds once some rows have no vector.
            (await t.countRows(`array_element(${column}, 1) IS NOT NULL`)) >= least
      )
        due.push(column);
    }
    return due;
  }

  private async mergeInto(name: string, records: Record<string, unknown>[]): Promise<void> {
    if (records.length === 0) return;
    await this.mergeRows((await this.table(name, "write")) as Lance.Table, name, records);
  }

  private async mergeRows(
    t: Lance.Table,
    name: string,
    records: Record<string, unknown>[],
  ): Promise<void> {
    const data = await arrowTable(this.m.lancedb, records, this.schemas(name));
    try {
      await merge(t, ["sha256", "view", "embedder"]).execute(data);
    } catch (error) {
      this.untidy = true;
      throw error;
    }
    // Train on the first write. A cache write can outlive an interrupted indexing batch.
    const columns = this.scalarColumns(name);
    if (columns.length === 0) return;
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    for (const column of columns) {
      if (!have.has(column)) await t.createIndex(column, { config: this.indexOf(column) });
    }
  }

  private async deleteFrom(name: string, where: string): Promise<void> {
    const t = await this.table(name, "modify");
    if (t) await t.delete(where);
  }

  private async select(name: string, where: string): Promise<Record<string, unknown>[]> {
    const t = await this.table(name, "read");
    if (!t) return [];
    checkDeadline();
    return (await t.query().where(where).toArray()) as Record<string, unknown>[];
  }

  async upsert(rows: Row[]): Promise<void> {
    await this.putRows(rows);
  }

  async replacePaths(tree: string, paths: string[], rows: Row[]): Promise<void> {
    if (!rows.length) return this.removePaths(tree, paths);
    if (!paths.length) return this.putRows(rows);
    const where = pathsWhere(tree, paths);
    return this.change(async (changes) => {
      const written = new Set(rows.filter((row) => row.tree === tree).map((row) => row.path));
      await this.goodbye(
        where,
        paths.every((path) => written.has(path)),
      );
      changes.remove({ tree, paths });
      await this.putRows(rows);
    });
  }

  private async putRows(rows: Row[]): Promise<void> {
    const records = rows.map((r) => {
      const o: Record<string, unknown> = {
        key: r.key,
        tree: r.tree,
        id: r.id,
        uri: r.uri,
        path: r.path,
        sha256: r.sha256,
        view: r.view,
        viewKind: r.viewKind,
        viewAnchor: r.anchor ? JSON.stringify(r.anchor) : null,
        text: r.text ?? null,
        _searchText: plainWords(r.searchText ?? r.text ?? "") || null,
        provenance: r.provenance ? JSON.stringify(r.provenance) : null,
        // Plain metadata is always an object. A tuple keeps sidecars distinct without a table migration.
        metadata: r.sidecar
          ? JSON.stringify([r.metadata ?? null, r.sidecar])
          : r.metadata
            ? JSON.stringify(r.metadata)
            : null,
      };
      for (const n of Object.keys(this.layout.fields)) o[n] = r.fields[n] ?? null;
      for (const s of this.layout.spaces) {
        const v = r.vectors[s.id];
        o[s.column] = v ?? null;
      }
      return o;
    });
    return this.change(async (changes) => {
      for (const record of records) record._row = "part";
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

  private toRow(o: Record<string, unknown>): StoredRow {
    checkDeadline();
    const list = (v: unknown) => (v as { toArray(): ArrayLike<unknown> }).toArray();
    const r: Record<string, unknown> = {};
    for (const n of FIXED_COLUMNS) {
      if (
        n === "fields" ||
        n === "viewKind" ||
        n === "viewAnchor" ||
        n === "provenance" ||
        n === "metadata" ||
        !present(o[n])
      )
        continue;
      r[n] = o[n];
    }
    const fields: Record<string, unknown> = {};
    for (const [n, type] of Object.entries(this.layout.fields)) {
      if (!present(o[n])) continue;
      fields[n] = type === "strings" ? Array.from(list(o[n])) : o[n];
    }
    r.fields = fields;
    if (present(o._searchText) && o._searchText !== o.text) r.searchText = o._searchText;
    if (present(o.viewKind)) r.viewKind = o.viewKind;
    if (present(o.viewAnchor)) r.anchor = JSON.parse(o.viewAnchor as string);
    if (present(o.provenance)) r.provenance = JSON.parse(o.provenance as string);
    if (present(o.metadata)) {
      const stored = JSON.parse(o.metadata as string);
      if (Array.isArray(stored)) {
        if (stored[0] !== null) r.metadata = stored[0];
        r.sidecar = stored[1];
      } else r.metadata = stored;
    }
    if (this.layout.spaces.some((s) => o[s.column] !== undefined)) {
      const vectors: Record<string, Float32Array> = {};
      for (const s of this.layout.spaces) {
        if (present(o[s.column])) vectors[s.id] = Float32Array.from(list(o[s.column]) as number[]);
      }
      r.vectors = vectors;
    }
    return r as unknown as StoredRow;
  }

  async sidecars(tree: string, ids?: string[]): Promise<Map<string, SidecarFields>> {
    const byId = new Map<string, SidecarFields>();
    const table = await this.table(this.layout.rowsName, "read");
    if (!table) return byId;
    const rows = await table
      .query()
      .select(["id", "metadata"])
      .where(
        `tree = ${sqlString(tree)} AND metadata IS NOT NULL${ids ? ` AND id IN (${sqlList(ids)})` : ""}`,
      )
      .toArray();
    for (const row of rows) {
      if (byId.has(row.id)) continue;
      const stored = JSON.parse(row.metadata);
      if (Array.isArray(stored)) byId.set(row.id, stored[1]);
    }
    return byId;
  }

  async *scan(
    filter: NonNullable<StoreQuery["filter"]>,
    o: Pick<StoreQuery, "vectors" | "searchText"> = {},
  ): AsyncIterable<Hit[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (t)
      yield* this.scanRows(t, compileFilter(filter, this.layout.fields, await this.missing(t)), o);
  }

  async *names(filter: FilterTerm[]): AsyncIterable<RowName[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return;
    const where = compileFilter(filter, this.layout.fields, await this.missing(t));
    const query = t.query().select([...NAME_COLUMNS]);
    const parts = this.parts(where);
    for await (const batch of parts ? query.where(parts) : query) {
      checkDeadline();
      const column = (name: string) => batch.getChild(name)?.toArray() as unknown as string[];
      const all = {
        key: column("key"),
        tree: column("tree"),
        id: column("id"),
        path: column("path"),
        view: column("view"),
        viewKind: column("viewKind"),
      };
      yield Array.from({ length: batch.numRows }, (_, i) => ({
        key: all.key[i] as string,
        tree: all.tree[i] as string,
        id: all.id[i] as string,
        path: all.path[i] as string,
        view: all.view[i] as string,
        viewKind: all.viewKind[i] as RowName["viewKind"],
      }));
    }
  }

  /**
   * The columns a read of rows takes. The vectors, and the words the text index holds for a row, are
   * for writing it again: only a read that asked for them takes them.
   */
  private columns(
    missing: string[],
    { vectors, searchText }: Pick<StoreQuery, "vectors" | "searchText"> = {},
  ): string[] {
    const names = this.schemas(this.layout.rowsName)
      .fields.map((f) => f.name)
      .filter((n) => !missing.includes(n) && !(RECORD_COLUMNS as readonly string[]).includes(n));
    return vectors
      ? names
      : names.filter(
          (n) => (searchText || n !== "_searchText") && !n.startsWith(VECTOR_COLUMN_PREFIX),
        );
  }

  /**
   * Declared fields a table of rows is known to have a column for, so that a search need not ask.
   * The version searches read gets a new column later than the one a save writes.
   */
  private stored = new WeakMap<Lance.Table, Set<string>>();

  /** The declared fields the rows have no column for yet: no document has set them. */
  private async missing(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const declared = Object.keys(layout.fields);
    const stored = this.stored.get(t) ?? new Set();
    this.stored.set(t, stored);
    if (declared.every((name) => stored.has(name))) return [];
    const typesOf = (schema: Arrow.Schema) =>
      new Map(schema.fields.map((f) => [f.name, String(f.type)]));
    const held = typesOf(await t.schema());
    const wanted = typesOf(this.schemas(layout.rowsName, layout));
    return declared.filter((name) => {
      if (!held.has(name)) return true;
      if (held.get(name) !== wanted.get(name))
        throw new GroveIndexError(
          "invalid_input",
          `The field "${name}" is declared as ${layout.fields[name]}, but the index holds it as ${
            { Utf8: "a string", Float64: "a number" }[held.get(name)!] ?? "strings"
          }.`,
          { hint: "Declare it with that type, or give the new field another name." },
        );
      if (layout === this.layout) stored.add(name);
      return false;
    });
  }

  /** Adds the columns of declared fields the rows lack. Returns whether there were any. */
  private async addFields(t: Lance.Table, layout = this.layout): Promise<boolean> {
    // Recovery can have put the table back to before an interrupted change.
    this.stored.delete(t);
    const missing = await this.missing(t, layout);
    if (!missing.length) return false;
    // LanceDB cannot read the schema its own client sends for this, so the types are given in SQL.
    const types = { string: "Utf8", version: "Utf8", number: "Float64", strings: "List(Utf8)" };
    await t.addColumns(
      missing.map((name) => ({
        name,
        valueSql: `arrow_cast(NULL, '${types[layout.fields[name]!]}')`,
      })),
    );
    return true;
  }

  private async *scanRows(
    t: Lance.Table,
    where?: string,
    o?: Pick<StoreQuery, "vectors" | "searchText">,
  ): AsyncIterable<Hit[]> {
    const all = t.query().select(this.columns(await this.missing(t), o));
    const parts = this.parts(where);
    const query = parts ? all.where(parts) : all;
    let page: Hit[] = [];
    for await (const batch of query) {
      for (const row of batch) {
        page.push({ row: this.toRow(row), score: 0 });
        if (page.length === 256) {
          yield page;
          page = [];
        }
      }
    }
    if (page.length) yield page;
  }

  async query(q: StoreQuery): Promise<Hit[]> {
    if (q.kinds?.length === 0) return [];
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return [];
    const missing = await this.missing(t);
    const columns = q.names
      ? [...NAME_COLUMNS, ...(q.fields ?? []).filter((name) => !missing.includes(name))]
      : this.columns(missing, q);
    const where = [
      q.kinds ? `viewKind IN (${sqlList(q.kinds)})` : undefined,
      compileFilter(q.filter ?? [], this.layout.fields, missing),
    ]
      .filter((w) => w !== undefined)
      .join(" AND ");
    let hits: Hit[];
    if (q.vector) {
      // Rows outside a vector index, or all of them without one, are compared one by one.
      const space = this.layout.spaces.find((s) => s.id === q.vector?.space);
      if (!space) return [];
      let vq = t
        .vectorSearch(Array.from(q.vector.value))
        .column(space.column)
        .distanceType("cosine")
        .select([...columns, "_distance"])
        .limit(q.limit);
      if (named(q.filter)) vq = vq.bypassVectorIndex();
      // Every group of the index, so a filter whose matches lie together loses none of them.
      else
        vq = vq
          .searchEffort(1)
          .refineFactor(Math.max(REFINE_FACTOR, Math.ceil(LEAST_REFINED / q.limit)));
      if (where) vq = vq.where(where);
      const found = (await vq.toArray()) as Record<string, unknown>[];
      hits = found.map((o) => ({ row: this.toRow(o), score: 1 - (o._distance as number) }));
    } else if (q.text !== undefined) {
      const found = await this.best(t, q.text, where, [...columns, "_score"], q.limit);
      hits = found.map((o) => ({ row: this.toRow(o), score: o._score as number }));
    } else {
      hits = [];
      const first = () => {
        hits.sort((a, b) => byKey(a.row, b.row));
        if (hits.length > q.limit) hits.length = q.limit;
      };
      for await (const page of this.scanRows(t, where, q)) {
        hits.push(...page);
        if (hits.length > 2 * q.limit + 1024) first();
      }
      first();
      return hits;
    }
    // Ties break by key, so equal stores answer in equal order.
    return hits.sort((a, b) => b.score - a.score || byKey(a.row, b.row));
  }

  /**
   * The rows that match the text best, equal scores by key. LanceDB takes any of the rows that
   * score the same at its limit, so when some are left there, they are read too: up to
   * `TIED_ROWS`, and past that only those whose key can still be among the first.
   */
  private async best(
    t: Lance.Table,
    text: string,
    where: string,
    columns: string[],
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    type Found = Record<string, unknown> & { key: string; _score: number };
    let above: Found[] = [];
    let last: string | undefined;
    for (let size = limit + 1; ; size = Math.max(TIED_ROWS, size * 4)) {
      const near = last === undefined ? [] : [`key <= ${sqlString(last)}`];
      const within = [...(where ? [`(${where})`] : []), ...near].join(" AND ");
      const found = (await this.matching(t, text, within, columns, size)) as Found[];
      const rows = new Map([...above, ...found].map((row) => [row.key, row]));
      const best = [...rows.values()]
        .sort((a, b) => b._score - a._score || byKey(a, b))
        .slice(0, limit);
      const cut = found.reduce((least, row) => Math.min(least, row._score), Infinity);
      if (found.length < size || cut < best.at(-1)!._score) return best;
      if (size < TIED_ROWS) continue;
      above = best.filter((row) => row._score > cut);
      last = best.at(-1)!.key;
    }
  }

  /** The rows that match the text best, any of those that score the same at the limit. */
  private async matching(
    t: Lance.Table,
    text: string,
    where: string | undefined,
    columns: string[],
    limit: number,
  ): Promise<Record<string, unknown>[]> {
    const search = fullText(text, this.m.lancedb);
    if (search === undefined) return [];
    checkDeadline();
    const query = t.query().fullTextSearch(search).select(columns).limit(limit);
    return (where ? query.where(where) : query).toArray();
  }

  /** Reads no row: a search asks this for each of its words. */
  async topScore(text: string, filter: FilterTerm[]): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return 0;
    const where = compileFilter(filter, this.layout.fields, await this.missing(t));
    const [best] = await this.matching(t, text, where, ["_score"], 1);
    return (best?._score as number | undefined) ?? 0;
  }

  /** Every documents table of the folder, whatever embedders it is of. */
  private async documentTables(): Promise<string[]> {
    return (await readdir(this.dir).catch(() => []))
      .filter((name) => name.startsWith(DOCUMENTS) && name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
  }

  /** A folder's record is the one written last, in any of its documents tables. */
  private async recorded(): Promise<
    { records: EmbedderRecord[]; at: number; table: string } | undefined
  > {
    let newest: (ReturnType<typeof toEmbedders> & { table: string }) | undefined;
    for (const name of await this.documentTables()) {
      const t = await this.table(name, "read");
      if (!t) continue;
      const _record = await this.recordIn(name, t, EMBEDDERS_KEY);
      const held = _record === undefined ? undefined : toEmbedders({ _record });
      if (held && (!newest || held.at > newest.at)) newest = { ...held, table: name };
    }
    return newest;
  }

  async embedders(): Promise<EmbedderRecord[]> {
    return (await this.recorded())?.records ?? [];
  }

  /**
   * The collections with rows in documents tables other than `current`, by table. Those of a
   * reindex are not among them.
   */
  private async besides(current: string): Promise<Map<string, string[]>> {
    const found = new Map<string, string[]>();
    const aside = await this.aside();
    for (const name of await this.documentTables()) {
      if (aside.includes(name)) continue;
      const t = name === current ? undefined : await this.table(name, "read");
      if (!t || !(await t.countRows("tree IS NOT NULL"))) continue;
      const trees = new Set<string>();
      for await (const batch of t.query().where("tree IS NOT NULL").select(["tree"]))
        for (const row of batch) trees.add(row.tree);
      found.set(name, [...trees]);
    }
    return found;
  }

  /**
   * What the tables of earlier embedders still hold. A collection that the current one has too
   * was built again, so `over` is what its rebuild left. `waiting` were not built again yet.
   */
  private async earlier(): Promise<{ current: string; over: string[]; waiting: string[] }> {
    const none = { current: this.layout.rowsName, over: [], waiting: [] };
    if ((await this.documentTables()).length < 2) return none;
    const current = (await this.recorded())?.table;
    if (current === undefined) return none;
    const trees = new Set([...(await this.besides(current)).values()].flat());
    const t = await this.table(current, "read");
    const over: string[] = [];
    const waiting: string[] = [];
    for (const tree of trees)
      ((await t?.countRows(`tree = ${sqlString(tree)}`)) ? over : waiting).push(tree);
    return { current, over, waiting };
  }

  /**
   * Takes collections out of the tables of earlier embedders. They are built again in this
   * store's own table, so nothing reads those rows any more. It is a removal like any other.
   */
  private async leaveEarlier(trees: string[], rebuilding?: string): Promise<void> {
    const found = await this.besides(this.layout.rowsName);
    if (![...found.values()].flat().some((tree) => trees.includes(tree))) return;
    await this.batch(async () => {
      const gone: [string, string][] = [];
      for (const [name, held] of found)
        for (const tree of held.filter((tree) => trees.includes(tree))) {
          gone.push([name, `tree = ${sqlString(tree)}`]);
          await this.forgetUnused(tree, rebuilding);
          const removal = this.startRemoval();
          const ids = new Set(removal.ids?.[tree]);
          const t = await this.table(name, "read");
          const documents = `_row = 'document' AND tree = ${sqlString(tree)}`;
          for await (const batch of t!.query().where(documents).select(["path"]))
            for (const { path } of batch) ids.add(path);
          removal.ids = { ...removal.ids, [tree]: [...ids] };
          await this.recordRemoval(removal);
        }
      // The record comes before the rows go.
      await this.commit();
      for (const [name, where] of gone) await this.deleteFrom(name, where);
    });
  }

  /** The documents table that other embedders have in this folder, with this store's fields. */
  layoutOf(embedders: LanceStoreOptions["embedders"]): TableLayout {
    return tableLayout({ embedders, fields: this.layout.fields });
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

  /** Set once the server writes the folder with other embedders, through another store. */
  retired = false;

  /** The tables of a reindex: every one that is marked and there, but the one that counts. */
  async aside(): Promise<string[]> {
    if (!existsSync(join(this.dir, "ledger.db"))) return [];
    const marked = (await this.bare()).facts(BESIDE);
    if (!marked.length) return [];
    const current = (await this.recorded())?.table;
    const there = await this.documentTables();
    return marked.filter((name) => name !== current && there.includes(name));
  }

  /**
   * What each document of a table is, by its key: its record, the number of the save that wrote
   * it and its fields. A patch of a document that a waiting save will replace keeps the number,
   * so the fields count too. Two tables that say the same of a document hold the same one.
   */
  private async stamps(
    name: string,
    of?: { tree: string; paths: string[] },
  ): Promise<Map<string, Stamped>> {
    const t = await this.table(name, "read");
    const found = new Map<string, Stamped>();
    if (!t) return found;
    const fixed = this.schemas("", { rowsName: "", fields: {}, spaces: [] }).fields;
    const known = new Set(fixed.map((field) => field.name));
    const fields = (await t.schema()).fields
      .map((field) => field.name)
      .filter((column) => !known.has(column) && !column.startsWith(VECTOR_COLUMN_PREFIX))
      .sort();
    const ofFields = new Map<string, string>();
    const columns = ["_row", ...SOURCE_COLUMNS, "_seq", ...fields];
    const all = `_row IN ('document', 'part')`;
    const where = of ? `${pathsWhere(of.tree, of.paths)} AND ${all}` : all;
    for await (const batch of t.query().where(where).select(columns)) {
      checkDeadline();
      for (const row of batch) {
        const key = documentKey(row.tree, row.path);
        if (row._row === "part") {
          if (ofFields.has(key)) continue;
          const values = fields.flatMap((column) => {
            const value = plainValue(row[column]);
            return present(value) ? [[column, value]] : [];
          });
          ofFields.set(key, values.length ? digest(values) : "");
        } else {
          const { origin, version, sha256, meta } = toSource(row);
          const stamp = digest([origin, version, sha256, meta, row._seq ?? 0]);
          found.set(key, { tree: row.tree, path: row.path, stamp });
        }
      }
    }
    for (const [key, document] of found) {
      const values = ofFields.get(key);
      if (values) document.stamp = digest([document.stamp, values]);
    }
    return found;
  }

  /**
   * How a table beside this one differs from it: the documents it lacks or has otherwise, and
   * those it has too much. `total` counts this table's. With `only`, by collection, it reads and
   * compares just those documents.
   */
  async differences(
    name: string,
    only?: Map<string, string[]>,
  ): Promise<{ total: number; lacking: Stamped[]; over: Stamped[] }> {
    const all = { total: 0, lacking: [] as Stamped[], over: [] as Stamped[] };
    for (const of of only ? pagesOf(only) : [undefined]) {
      const own = await this.stamps(this.layout.rowsName, of);
      const other = await this.stamps(name, of);
      all.total += own.size;
      for (const [key, d] of own) if (other.get(key)?.stamp !== d.stamp) all.lacking.push(d);
      for (const [key, d] of other) if (!own.has(key)) all.over.push(d);
    }
    return all;
  }

  /** Every row of these documents of a collection, with the vectors of `spaces` alone. */
  async rowsOf(
    tree: string,
    paths: string[],
    spaces: string[] = [],
  ): Promise<Record<string, unknown>[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return [];
    return this.rowsWith(t, pathsWhere(tree, paths), spaces.map(vectorColumn));
  }

  private async rowsWith(
    t: Lance.Table,
    where: string,
    vectors: string[] = [],
  ): Promise<Record<string, unknown>[]> {
    const columns = (await t.schema()).fields
      .map(({ name }) => name)
      .filter((name) => !name.startsWith(VECTOR_COLUMN_PREFIX) || vectors.includes(name));
    const rows: Record<string, unknown>[] = [];
    for await (const batch of t.query().where(where).select(columns)) {
      checkDeadline();
      for (const row of batch)
        rows.push(Object.fromEntries(columns.map((column) => [column, plainValue(row[column])])));
    }
    return rows;
  }

  /** The column a vector of the space `id` goes to. */
  columnOf(id: string): string {
    return vectorColumn(id);
  }

  /** The table's number of commits, which says whether anything was written since. */
  async written(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    return t ? t.version() : 0;
  }

  /** The number of documents, of every collection. */
  async documents(): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    return t ? t.countRows("_row = 'document'") : 0;
  }

  /** The change of embedders that this program works on. */
  reindex?: Reindex;

  /**
   * The media of a documents table that has no vector in a space that takes it: the names of its
   * parts, each with its document. `takes` has the ids of the spaces for each kind of view.
   */
  async withoutVector(
    name: string,
    takes: Record<string, string[]>,
    only?: { tree: string; paths: string[] },
  ): Promise<Map<string, { tree: string; path: string }>> {
    const lacking = new Map<string, { tree: string; path: string }>();
    const t = await this.table(name, "read");
    const spaces = [...new Set(Object.values(takes).flat())];
    if (!t || !spaces.length) return lacking;
    const held = new Set((await t.schema()).fields.map((field) => field.name));
    const known = spaces.filter((id) => held.has(vectorColumn(id)));
    const segments = new Set<string>();
    const query = t
      .query()
      .where(
        `${only ? `${pathsWhere(only.tree, only.paths)} AND ` : ""}_row = 'part' AND viewKind IN (${sqlList(Object.keys(takes))})`,
      )
      .select(
        new Map([
          ...["key", "tree", "path", "viewKind"].map((column) => [column, column] as const),
          ...known.map((id, i) => [`has${i}`, `${vectorColumn(id)} IS NOT NULL`] as const),
        ]),
      );
    const names = new Map<string, Set<string>>();
    for await (const batch of query)
      for (const row of batch) {
        const has = known.filter((_, i) => row[`has${i}`]);
        // A part of a clip that a job cut has the vector for the whole.
        const whole = String(row.key).replace(SEGMENT, "");
        if (whole !== row.key) {
          for (const id of has) segments.add(`${whole}\0${id}`);
          continue;
        }
        const lacks = (takes[row.viewKind] ?? []).filter((id) => !has.includes(id));
        if (!lacks.length) continue;
        lacking.set(whole, { tree: row.tree, path: row.path });
        names.set(whole, new Set(lacks));
      }
    for (const [key, lacks] of names)
      if ([...lacks].every((id) => segments.has(`${key}\0${id}`))) lacking.delete(key);
    return lacking;
  }

  /**
   * The bytes a table for `layout` can take beside this one: with its other columns as they are,
   * and twice, as an upkeep writes a table again before the files it replaces go.
   */
  async besideBytes(layout: TableLayout): Promise<number> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return 0;
    const parts = await t.countRows("_row = 'part'");
    const vectors = ({ spaces }: TableLayout) =>
      4 * parts * spaces.reduce((sum, { dimension }) => sum + dimension, 0);
    const rest = Math.max(0, (await this.measured()).table - vectors(this.layout));
    // The table can be written again once, and the cache keeps what was embedded.
    return 2 * (rest + vectors(layout)) + vectors(layout);
  }

  /** Marks a table as one that a reindex fills, before it has rows. The caller holds the step lock. */
  async markBeside(layout: TableLayout): Promise<void> {
    (await this.ledger(true)).fact(BESIDE + layout.rowsName);
  }

  /**
   * Writes documents to the table beside this one, each with all its rows, in place of what that
   * has of them. A document that this table does not hold any more, or holds otherwise by now, is
   * left out: a removal made while its vectors were is not undone. The caller holds the step lock.
   */
  async putBeside(
    layout: TableLayout,
    documents: { of: Stamped; records: Record<string, unknown>[] }[],
  ): Promise<Stamped[]> {
    const written: Stamped[] = [];
    for (const [tree, group] of Map.groupBy(documents, ({ of }) => of.tree)) {
      const paths = group.map(({ of }) => of.path);
      const now = await this.stamps(this.layout.rowsName, { tree, paths });
      const whole = group.filter(
        ({ of }) => now.get(documentKey(tree, of.path))?.stamp === of.stamp,
      );
      if (!whole.length) continue;
      const records = whole.flatMap((document) => document.records);
      await this.room(sizeOfAll(records));
      const ledger = await this.ledger(true);
      // The state that a server went on from can have the job that fills the table, and not its mark.
      if (!ledger.facts(BESIDE).includes(layout.rowsName)) await this.markBeside(layout);
      const t = (await this.table(layout.rowsName, "write", layout))!;
      await this.beforeRows(t, ledger, layout);
      await this.sameColumns(t);
      const where = pathsWhere(
        tree,
        whole.map(({ of }) => of.path),
      );
      const takesOut = await this.takesOut(t, where, true, records);
      if (takesOut || (await t.countRows(where)))
        await this.batch(async () => {
          await this.goodbye(where, true, layout.rowsName);
          const spaces = layout.spaces.map(({ id, column }) => [id, column] as const);
          await this.kept(
            records
              .filter(({ _row }) => _row === "part")
              .map((record) => ({
                tree,
                sha256: record.sha256 as string,
                vectors: Object.fromEntries(
                  spaces.flatMap(([id, column]) =>
                    record[column] ? [[id, record[column] as Float32Array]] : [],
                  ),
                ),
              })),
          );
        });
      await this.surely(t, async () =>
        merge(t, "key", takesOut ? where : undefined).execute(await this.wholeRows(t, records)),
      );
      written.push(...whole.map(({ of }) => of));
    }
    return written;
  }

  /** Commits again what lost to the upkeep. */
  private async surely(t: Lance.Table, write: () => Promise<unknown>): Promise<void> {
    for (let tries = 1; ; tries++)
      try {
        return void (await write());
      } catch (error) {
        if (!isConflict(error) || tries >= CONFLICT_TRIES) throw error;
        await t.checkoutLatest();
      }
  }

  /** Gives a table the columns of this one's rows that it lacks: other collections' fields. */
  private async sameColumns(t: Lance.Table): Promise<void> {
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
   * Takes documents out of a table beside this one, unless this one holds them the same by now.
   * What they leave behind is recorded first. The caller holds the step lock.
   */
  async takeBeside(name: string, documents: Stamped[]): Promise<void> {
    if (!(await this.aside()).includes(name)) return;
    for (const [tree, group] of Map.groupBy(documents, (document) => document.tree))
      for (let i = 0; i < group.length; i += FORGET_BATCH) {
        const paths = group.slice(i, i + FORGET_BATCH).map(({ path }) => path);
        const own = await this.stamps(this.layout.rowsName, { tree, paths });
        const other = await this.stamps(name, { tree, paths });
        const gone = [...other].flatMap(([key, { path, stamp }]) =>
          own.get(key)?.stamp === stamp ? [] : [path],
        );
        if (!gone.length) continue;
        const where = pathsWhere(tree, gone);
        await this.batch(() => this.goodbye(where, false, name));
        const t = await this.table(name, "modify");
        if (t) await this.surely(t, () => t.delete(where));
      }
  }

  /**
   * What was found in each table beside this one that this one does not hold the same, and the mark
   * up to which it was looked for. From there on only what is written can differ.
   */
  private readonly stale = new Map<string, { mark: Mark; documents: Stamped[] }>();

  /** Looks for more of it. `marked` reads the ledger with the step lock held. */
  private async findStale(
    names: string[],
    marked: (read: () => void) => Promise<boolean>,
  ): Promise<boolean> {
    const ledger = await this.ledger(true);
    const since = new Map<string, ReturnType<Ledger["since"]>>();
    const read = () => {
      for (const name of names) since.set(name, ledger.since(this.stale.get(name)?.mark));
    };
    if (!(await marked(read))) return false;
    for (const [name, { mark, written }] of since) {
      const documents = written ? this.stale.get(name)!.documents : [];
      for (const of of written ? pagesOf(written) : [undefined]) {
        const own = await this.stamps(this.layout.rowsName, of);
        for (const [key, document] of await this.stamps(name, of))
          if (own.get(key)?.stamp !== document.stamp) documents.push(document);
      }
      this.stale.set(name, { mark, documents });
    }
    return true;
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
  private async erasable(
    turn: Turn,
    alone?: { release(): Promise<void> },
  ): Promise<Removal[] | undefined> {
    const names = alone ? [] : await this.aside();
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
    const held = alone ?? (await this.alone(turn));
    if (!held) return undefined;
    try {
      return (await this.clearAside()) ? await this.removals() : undefined;
    } finally {
      if (!alone) await held.release();
    }
  }

  /**
   * Takes new rows into the search indexes of a table beside this one, and builds those it is
   * due. Saves go on. Answers whether it is done, which a save can prevent.
   */
  async indexBeside(layout: TableLayout): Promise<boolean> {
    const name = layout.rowsName;
    const held = await this.waited("upkeep");
    try {
      const t = await this.table(name, "read", layout);
      if (!t) return true;
      for (const column of await this.vectorsDue(t, layout))
        await t.createIndex(column, { config: this.vectorIndex(), replace: true });
      const { before } = await this.staying(name, t, Date.now() - KEEP_VERSIONS_MS);
      await compact(t, this.folderOf(name), before);
      return true;
    } catch (error) {
      if (!isConflict(error)) throw error;
      return false;
    } finally {
      held.release();
    }
  }

  /**
   * Makes the table beside this one the one that counts, in one commit: its record of the
   * embedders is then the newest, and it has this table's records of what each collection was
   * built from. This table is left as it is. The caller holds the step lock, and found nothing
   * that differs in this hold.
   */
  async switchTo(layout: TableLayout, records: EmbedderRecord[]): Promise<void> {
    const own = await this.table(this.layout.rowsName, "read");
    const built = own ? await this.rowsWith(own, "_row = 'built'") : [];
    const t = (await this.table(layout.rowsName, "write", layout))!;
    const ledger = await this.ledger(true);
    await this.beforeRows(t, ledger, layout);
    await this.sameColumns(t);
    // Before the commit, so that no upkeep takes this table for one that a rebuild left.
    ledger.fact(BESIDE + this.layout.rowsName);
    // Later than the record that counts now, also when the clock was set back.
    const at = Math.max(Date.now(), ((await this.recorded())?.at ?? 0) + 1);
    const rows = [embeddersRecord(records, at), ...built];
    await this.surely(t, async () =>
      merge(t, "key", "_row = 'built'").execute(await this.wholeRows(t, rows)),
    );
    ledger.fact(BESIDE + layout.rowsName, false);
  }

  /** Drops the tables of a reindex, and the cached vectors that only they used. The caller holds the step lock. */
  async dropBeside(): Promise<void> {
    const names = await this.aside();
    if (!names.length) return;
    await this.batch(() => this.forgetUnused());
    await this.quiet(() => this.drop(names));
    this.tendLater();
  }

  async recordEmbedders(records: EmbedderRecord[]): Promise<void> {
    return this.change((changes) => changes.put([embeddersRecord(records, Date.now())]));
  }

  /** Whether this collection has documents, and only in tables made for other embedders. */
  async heldByAnotherLayout(tree: string): Promise<boolean> {
    if (!(await this.guard("read"))) return false;
    checkDeadline();
    const names = await this.documentTables();
    const where = `_row = 'document' AND tree = ${sqlString(tree)}`;
    const holds = async (name: string) => {
      checkDeadline();
      const table = await this.table(name, "read");
      return ((await table?.countRows(where)) ?? 0) > 0;
    };
    const own = this.layout.rowsName;
    if (names.includes(own) && (await holds(own))) {
      this.settled.add(tree);
      return false;
    }
    const aside = await this.aside();
    // The table of a reindex can hold what this one lost since, and is no other index's.
    const others = aside.includes(own) ? names : names.filter((name) => !aside.includes(name));
    for (const name of others) if (name !== own && (await holds(name))) return true;
    return false;
  }

  async collections(): Promise<CollectionRecord[]> {
    await this.format();
    if (
      !(await stat(this.dir).then(
        () => true,
        () => false,
      ))
    )
      return [];
    checkDeadline();
    const names = new Set(await (await this.connection()).tableNames());
    checkDeadline();
    // A store keeps one documents table per table layout (its embedders). A store
    // opened with a layout (an index's) counts only its own; one opened without (a listing
    // from a store spec) takes, per collection, the layout whose table was written last.
    const rows = DOCUMENTS;
    const own = this.layout.rowsName.slice(rows.length);
    const layouts =
      this.layout.spaces.length > 0
        ? [own]
        : [...names].flatMap((n) => (n.startsWith(rows) ? [n.slice(rows.length)] : []));
    const chosen = new Map<string, { at: number; record: CollectionRecord }>();
    for (const layout of layouts.sort()) {
      checkDeadline();
      if (!names.has(`${rows}${layout}`)) continue;
      const found = new Map<string, CollectionRecord>();
      const entry = (name: string): CollectionRecord => {
        let e = found.get(name);
        if (!e) found.set(name, (e = { name, documents: 0, builtFrom: null }));
        return e;
      };
      let at = 0;
      for (const kind of ["sources", "built"] as const) {
        checkDeadline();
        const name = `${rows}${layout}`;
        const t = names.has(name) ? await this.table(name, "read") : undefined;
        if (!t) continue;
        checkDeadline();
        for (const v of await t.listVersions()) {
          checkDeadline();
          at = Math.max(at, new Date(v.timestamp).getTime());
        }
        checkDeadline();
        const all = t.query().select(kind === "sources" ? ["tree"] : ["tree", "_record"]);
        const held = (await all
          .where(`_row = '${kind === "built" ? "built" : "document"}'`)
          .toArray()) as Record<string, unknown>[];
        for (const o of held) {
          checkDeadline();
          const e = entry(o.tree as string);
          if (kind === "sources") e.documents += 1;
          else e.builtFrom = toBuilt(o);
        }
      }
      for (const record of found.values()) {
        checkDeadline();
        const prior = chosen.get(record.name);
        if (!prior || at >= prior.at) chosen.set(record.name, { at, record });
      }
    }
    return [...chosen.values()]
      .map((c) => c.record)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  async clearBuiltFrom(tree: string): Promise<void> {
    return this.change((changes) => changes.remove({ keys: [builtKey(tree)] }));
  }

  async recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void> {
    return this.change((changes) => changes.put([builtRecord(tree, built)]));
  }

  /** Every search asks for it twice, and it changes only with a build. */
  async builtFrom(tree: string): Promise<BuiltFrom | undefined> {
    const name = this.layout.rowsName;
    const t = await this.table(name, "read");
    checkDeadline();
    const _record = t && (await this.recordIn(name, t, builtKey(tree)));
    return _record === undefined ? undefined : toBuilt({ _record });
  }

  async sources(tree: string): Promise<SourceRow[]> {
    return this.readSources(`tree = ${sqlString(tree)}`);
  }

  async hasOthers(tree: string, origin: string, heardBy?: string): Promise<boolean> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return false;
    // Only a document's row has an origin.
    const [from, meta] = ["_origin", "_meta"];
    const where = [
      `tree = ${sqlString(tree)}`,
      `${from} != ${sqlString(origin)}`,
      ...(heardBy === undefined
        ? []
        : [
            `contains(${meta}, ${sqlString(HEARD)})`,
            `NOT ends_with(${meta}, ${sqlString(heardMark(heardBy))})`,
          ]),
    ].join(" AND ");
    checkDeadline();
    return (await t.query().where(where).select([from]).limit(1).toArray()).length > 0;
  }

  /** Kinds a row was found of. They may have gone since, which costs a search only time. */
  private kindsFound = new Set<ViewKind>();
  /** Kinds no row was found of in this version of the rows. */
  private kindsMissing?: { table: Lance.Table; version: number; kinds: Set<ViewKind> };

  async mayHold(kinds: readonly ViewKind[]): Promise<boolean> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return false;
    const version = await t.version();
    if (this.kindsMissing?.table !== t || this.kindsMissing.version !== version)
      this.kindsMissing = { table: t, version, kinds: new Set() };
    const missing = this.kindsMissing.kinds;
    for (const kind of kinds) {
      if (this.kindsFound.has(kind)) return true;
      if (missing.has(kind)) continue;
      checkDeadline();
      const where = `viewKind = ${sqlString(kind)}`;
      const [row] = await t.query().where(where).select(["viewKind"]).limit(1).toArray();
      (row ? this.kindsFound : missing).add(kind);
      if (row) return true;
    }
    return false;
  }

  async sourcesByPaths(tree: string, paths: string[]): Promise<SourceRow[]> {
    return [...(await this.heldDocuments(tree, paths)).values()].map(({ source }) => source);
  }

  async *sourcePaths(tree: string, origin: string): AsyncIterable<string[]> {
    if (!(await this.table(this.layout.rowsName, "read"))) return;
    yield* this.paths(
      this.layout.rowsName,
      `tree = ${sqlString(tree)} AND _origin = ${sqlString(origin)}`,
    );
  }

  private async *paths(name: string, where: string): AsyncIterable<string[]> {
    const pages = this.pathPages(name, where);
    try {
      while (true) {
        const page = await pages.next();
        if (page.done) return;
        yield page.value;
      }
    } finally {
      void pages.return().catch(() => {});
    }
  }

  private async *pathPages(name: string, where: string) {
    const t = await this.table(name, "read");
    if (!t) return;
    const query = t.query().select(["path"]).where(where);
    for await (const batch of query) {
      const paths = batch.getChild("path");
      if (!paths) continue;
      for (let i = 0; i < paths.length; i += 256) {
        yield Array.from(paths.slice(i, i + 256)) as string[];
      }
    }
  }

  private async readSources(where: string): Promise<SourceRow[]> {
    // Without a rows table its sources describe nothing that exists.
    const rows = await this.table(this.layout.rowsName, "read");
    if (!rows) return [];
    checkDeadline();
    const held = rows.query().where(`_row = 'document' AND ${where}`).select(SOURCE_COLUMNS);
    return (await held.toArray()).map(toSource);
  }

  async putSources(rows: SourceRow[]): Promise<void> {
    return this.change((changes) => changes.put(rows.map(documentRecord)));
  }

  async removeSources(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    return this.change((changes) =>
      changes.remove({ keys: paths.map((path) => documentKey(tree, path)) }),
    );
  }

  async cachedVectors(
    embedder: string,
    keys: { sha256: string; view: string }[],
  ): Promise<CachedVector[]> {
    if (keys.length === 0) return [];
    const wanted = new Set(keys.map((k) => `${k.sha256}\0${k.view}`));
    const shas = [...new Set(keys.map((k) => k.sha256))];
    const t = await this.table("vectors", "read");
    if (!t) return [];
    checkDeadline();
    const where = `embedder = ${sqlString(embedder)} AND sha256 IN (${sqlList(shas)})`;
    const asked = (o: Record<string, unknown>) => wanted.has(`${o.sha256}\0${o.view}`);
    // The names first: a filter reads every column it is asked for, for all rows outside an index.
    const names = await t.query().where(where).select(["sha256", "view"]).withRowId().toArray();
    const ids = names.filter(asked).map((o) => o._rowid as bigint);
    if (!ids.length) return [];
    checkDeadline();
    const columns = ["sha256", "view", "vec"];
    let found: Record<string, unknown>[] = await t.takeRowIds(ids).select(columns).toArray();
    // A merge in between moves rows, and an id that no longer stands is left out.
    if (found.length < ids.length) {
      checkDeadline();
      found = (await t.query().where(where).select(columns).toArray()).filter(asked);
    }
    return found.map((o) => ({
      sha256: o.sha256 as string,
      view: o.view as string,
      vec: Float32Array.from(
        (o.vec as { toArray(): ArrayLike<number> }).toArray() as ArrayLike<number>,
      ),
    }));
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.mergeInto("vectors", cacheRecords(embedder, vectors));
  }

  /** As `cacheVectors`, at the same time as the commit of the open save, which writes their rows. */
  async cacheWithSave(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.change((changes) => {
      changes.vectors.push(...cacheRecords(embedder, vectors));
    });
  }

  async jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]> {
    if (keys.length === 0) return [];
    return (await this.ledger())?.vendorJobs(embedder, keys) ?? [];
  }

  async recordJobs(embedder: string, jobs: JobRecord[]): Promise<void> {
    if (jobs.length === 0) return;
    return (await this.ledger(true)).recordVendorJobs(embedder, jobs);
  }

  async removeJobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<void> {
    if (keys.length === 0) return;
    return (await this.ledger())?.removeVendorJobs(embedder, keys);
  }

  /**
   * Refresh indexes after a batch, and compact each table.
   */
  async optimize(): Promise<void> {
    return this.tendNow();
  }

  /** The upkeep in progress. */
  tending?: Promise<void>;
  private tendAgain = false;
  private tendTimer?: NodeJS.Timeout;
  /** The last upkeep lost a commit to a save. The next one runs alone. */
  private lostUpkeep = false;
  /**
   * An upkeep or a write that failed, or a program that was killed, may have left files that no
   * version names. The next upkeep deletes them first. So does a program's first one.
   */
  private untidy = true;
  /** A save was refused for want of room: the upkeep deletes what it can, due or not. */
  private short = false;
  private closed = false;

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
  }

  /** Runs a folder's upkeep now, due or not, unless another program is at it. */
  private async tendNow(): Promise<void> {
    await this.commit();
    await this.idle();
    await this.tend(true);
    // Once more, alone, when a save won a conflict with it.
    if (this.lostUpkeep) await this.tend(true);
  }

  /** Resolves once no upkeep is running. */
  async idle(): Promise<void> {
    while (this.tending) await this.tending;
  }

  /** Ends the upkeep's waits for another program, and resolves once no upkeep is running. */
  async rest(): Promise<void> {
    this.resting.abort();
    await this.idle();
  }

  private readonly resting = new AbortController();

  /** The upkeep's waits for the step lock, which a drop of tables ends. */
  private readonly yielding = new Set<AbortController>();
  private quieting = 0;

  /**
   * The step lock for the upkeep, apart from any save of this store that holds it. A drop of tables
   * holds it and waits for the upkeep, so it ends this wait. The lock alone: finishing a reset is a
   * step's work, and it waits for the upkeep.
   */
  private async stepLock(): Promise<{ release(): Promise<void> }> {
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
      return this.took(await this.waited("step", signal));
    } finally {
      this.yielding.delete(yields);
    }
  }

  /**
   * Runs what closes and deletes tables with no upkeep at them: this store's has ended, and the
   * upkeep lock keeps another program's out.
   */
  private async quiet<T>(work: () => Promise<T>): Promise<T> {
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

  /** Looks again when the oldest removal has waited long enough. Never keeps a process alive. */
  tendLater(): void {
    if (this.closed || this.tendTimer) return;
    this.tendTimer = setTimeout(() => {
      this.tendTimer = undefined;
      this.upkeepSoon();
    }, KEEP_VERSIONS_MS + 1000).unref();
  }

  /** The documents table when rows outside its text index are about to slow searches. */
  private async behindIndex(): Promise<Lance.Table | undefined> {
    const t = await this.table(this.layout.rowsName, "read");
    const text = t && (await t.listIndices()).find(({ columns }) => columns[0] === "_searchText");
    const stats = text && (await t.indexStats(text.name));
    if (!stats) return undefined;
    const rows = stats.numIndexedRows + stats.numUnindexedRows;
    return stats.numUnindexedRows > Math.max(UNINDEXED_ROWS, UNINDEXED_SHARE * rows)
      ? t
      : undefined;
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
    await (await import("./parts.ts")).sweepParts(this.dir);
    this.copy?.forgetAhead();
    const behind = now ? await this.table(this.layout.rowsName, "read") : await this.behindIndex();
    const erasing = await this.eraseDue();
    if (!behind && !erasing && !this.short) return;
    // `lock` and not `tryLock`: beside steady saves a try never finds the lock free. The step lock
    // is always the first of the two: a drop of tables holds it and waits for the upkeep's.
    let alone: { release(): Promise<void> } | undefined;
    if (this.lostUpkeep || this.untidy)
      try {
        alone = await this.stepLock();
      } catch {
        if (this.lostUpkeep) return;
      }
    const held = tryLock(this.dir, "upkeep");
    // Another call does it.
    if (!held) return alone?.release();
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
        // Only a call that lost to a save keeps the saves waiting for all of its work.
        if (!this.lostUpkeep) {
          await alone.release();
          alone = undefined;
        }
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
        // The copy takes the merged files now, so that the files they replace can go.
        if (this.copy?.savedInCopy) this.copy.soon();
      }
      if (erasing) await this.eraseNow(turn, {}, alone);
      this.lostUpkeep = false;
    } catch (error) {
      // Whatever ended it, it may have left files that no version names.
      this.untidy = true;
      if (!isConflict(error)) throw error;
      this.lostUpkeep = true;
      this.tendAgain = true;
    } finally {
      this.worked.ms = this.workedMs;
      this.worked.since = undefined;
      turn.held?.release();
      await alone?.release();
    }
  }

  private folderOf(name: string): string {
    return join(this.dir, `${name}.lance`);
  }

  /** What removing documents still has to do, the oldest first. */
  async removals(): Promise<Removal[]> {
    return ((await this.ledger())?.erasures<Removal>() ?? []).sort((a, b) => a.at - b.at);
  }

  private async recordRemoval(removal: Removal): Promise<void> {
    const { id } = removal;
    const open = this.pending;
    if (open) open.removals.set(id, removal);
    else (await this.ledger(true)).erasure(id, removal);
  }

  private async unrecordRemovals(removals: Removal[]): Promise<void> {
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

  /** The removal the open batch makes. Its record is written with the batch. */
  private removing?: Removal;

  private startRemoval(): Removal {
    this.removing ??= {
      id: randomUUID(),
      at: Date.now(),
      rewrittenAt: 0,
      vectors: [],
      media: [],
      unused: false,
      replaced: true,
    };
    return this.removing;
  }

  /**
   * Records that the rows this matches are about to go, when there are any. `replaced` says that
   * each of their documents is written again in the same batch.
   */
  private async goodbye(
    where: string,
    replaced = false,
    name = this.layout.rowsName,
  ): Promise<void> {
    const vectors = new Set<string>();
    const media = new Set<string>();
    let found = false;
    const ids: Record<string, Set<string>> = {};
    const t = await this.table(name, "read");
    if (!t) return;
    const columns =
      name === this.layout.rowsName
        ? this.layout.spaces.map((s) => s.column)
        : await vectorColumns(t);
    for await (const batch of t
      .query()
      .where(this.parts(where)!)
      .select(["tree", "path", "sha256", "viewKind", ...columns])) {
      for (const row of batch) {
        found = true;
        (ids[row.tree] ??= new Set()).add(row.path);
        const own = cachePrefix(row.tree);
        if (MEDIA_KINDS.includes(row.viewKind)) media.add(own + row.sha256);
        for (const column of columns) {
          const vector = row[column] as { toArray(): Float32Array } | null;
          if (vector) vectors.add(own + fingerprint(vector.toArray()));
        }
      }
    }
    if (!found) return;
    const removal = this.startRemoval();
    if (!replaced) delete removal.replaced;
    removal.vectors = [...new Set([...removal.vectors, ...vectors])];
    removal.media = [...new Set([...removal.media, ...media])];
    removal.ids = Object.fromEntries(
      Object.entries(ids).map(([tree, gone]) => [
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
  private async forgetUnused(tree?: string, rebuilding?: string): Promise<void> {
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
  private async kept(rows: Pick<Row, "tree" | "sha256" | "vectors">[]): Promise<void> {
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

  async removal(): Promise<RemovalStatus> {
    const ledger = await this.ledger();
    const since = ledger?.oldestRemoval();
    const { over, waiting } = await this.earlier();
    const erased = since === undefined && !over.length && !waiting.length;
    // A copy in a bucket still holds them until its new base has landed and its old files are deleted.
    const behind = ledger?.copied() && (ledger.marks().base || ledger.deletes().length);
    return {
      complete: erased && !behind,
      ...(since !== undefined && { since: new Date(since).toISOString() }),
      ...(waiting.length && { rebuild: waiting.sort() }),
      ...this.copy?.backups?.holding(erased ? ledger!.erased() : undefined),
    };
  }

  /**
   * Whether a removal has waited long enough for its next step. The earlier version of a document
   * that was saved again waits longer for its first, the rewrite, unless it goes with another's.
   */
  private readonly ripe = ({
    at,
    rewrittenAt,
    replaced,
  }: Pick<Removal, "at" | "rewrittenAt" | "replaced">) =>
    Math.max(at, rewrittenAt) <
    Date.now() - (replaced && !rewrittenAt ? REPLACED_KEEP_MS : KEEP_VERSIONS_MS);

  /** The removals that wait for no rebuild. */
  private async notRebuilding<T extends Pick<Removal, "at" | "rebuilding">>(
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

  /** What a rebuild left in the tables of earlier embedders. A store of other ones leaves it alone. */
  private async leftover(): Promise<string[]> {
    const { current, over } = await this.earlier();
    return current === this.layout.rowsName ? over : [];
  }

  async eraseDue(): Promise<boolean> {
    await this.commit();
    const next = (await this.ledger())?.nextErasures() ?? [];
    return (await this.notRebuilding(next)).some(this.ripe) || (await this.leftover()).length > 0;
  }

  /**
   * First every file that held a removed document is written again without it, for several removals
   * together. The replaced files go once no search can be reading them.
   */
  async erase(options: EraseOptions = {}): Promise<RemovalStatus> {
    // One upkeep call runs per folder. This store's own can take longer than a lock is waited for.
    await this.idle();
    const turn: Turn = { held: await this.waited("upkeep") };
    try {
      return await this.eraseNow(turn, options);
    } catch (error) {
      this.untidy = true;
      if (!isConflict(error)) throw error;
    } finally {
      turn.held?.release();
    }
    // A save won the commit. This try runs alone, and takes the step lock first, as every holder
    // of both does.
    const alone = await this.hold();
    turn.held = tryLock(this.dir, "upkeep");
    try {
      if (!turn.held) return await this.removal();
      return await this.eraseNow(turn, options, alone);
    } finally {
      turn.held?.release();
      await alone.release();
    }
  }

  /**
   * The step lock for upkeep that needs the tables to itself. A program that holds both locks took
   * the step lock first, so when it is not free the upkeep's is given up and taken again after it.
   * `false` when another upkeep came between.
   */
  private async alone(turn: Turn): Promise<{ release(): Promise<void> } | false> {
    const free = await this.tryHold();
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

  /** `alone` is the step lock, when the caller holds it: it is let go once the files are written. */
  private async eraseNow(
    turn: Turn,
    options: EraseOptions = {},
    alone?: { release(): Promise<void> },
  ): Promise<RemovalStatus> {
    await this.commit();
    await this.leaveEarlier(await this.leftover());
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
    if (due.length > 0 && (o.now || atOnce || due.some(this.ripe))) {
      const found = await this.erasable(turn, alone);
      if (!found) return this.removal();
      held = found;
      due = unwritten(await freeOf(held));
    } else due = [];
    // After the records are read, so that it covers each. Work that only a later release can read
    // may hold a removed document. Then nothing here says that the document is erased, until that
    // work is done or cancelled.
    if (due.length > 0 && (await this.trimQueue())) {
      await this.forget(due);
      await this.settleLedger(due);
      await this.rewrite();
      // No earlier than its last versions, also when the clock was set back meanwhile.
      const made = [Date.now()];
      for (const name of await this.tablesHeld())
        for (const v of await (await this.table(name, "read"))!.listVersions())
          made.push(v.timestamp.getTime());
      const rewrittenAt = Math.max(...made);
      await this.batch(async () => {
        for (const removal of due) {
          Object.assign(removal, { rewrittenAt, vectors: [], media: [] });
          await this.recordRemoval(removal);
        }
      });
    }
    // What follows waits for running searches, and one by example can need the step lock.
    await alone?.release();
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

  /** Which of these hashes, each after its collection's prefix, are those of a part in this table. */
  private async holding(name: string, hashes: string[]): Promise<string[]> {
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
    const strays: string[] = [];
    for (const name of ["vectors"])
      if (await (await this.table(name, "read"))?.countRows(stray)) strays.push(name);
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
      for await (const batch of cache.query().where("starts_with(embedder, '/')"))
        for (const row of batch) {
          if (cachedGoes(row.embedder, row.sha256, row.vec.toArray()))
            gone.push(
              `(sha256 = ${sqlString(row.sha256)} AND view = ${sqlString(row.view)} AND embedder = ${sqlString(row.embedder)})`,
            );
        }
    const ledger = await this.ledger();
    for (const key of ledger?.vendorJobKeys() ?? [])
      if (!key.embedder.startsWith("/") || goes(media, key.embedder, key.sha256))
        ledger!.removeVendorJobs(key.embedder, [key]);
    if (!strays.length && !gone.length) return;
    await this.batch(async () => {
      for (const name of strays) await this.deleteFrom(name, stray);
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

  /** Writes a queue file under a random name. It is on the disk when this returns. */
  async queueFile(bytes: Uint8Array): Promise<string> {
    const folder = join(this.dir, QUEUE_FOLDER);
    const made = await mkdir(folder, { recursive: true });
    const name = randomUUID();
    const part = join(folder, `${name}.part`);
    await writeFile(part, bytes, { flush: true });
    await rename(part, join(folder, name));
    await syncFolders(folder, made ? this.dir : folder);
    // As the ledger names it: its place in the folder, which is its name in a copy too.
    return `${QUEUE_FOLDER}/${name}`;
  }

  /**
   * Writes the queue files again that hold more than what waits: without the documents that were
   * saved, removed or replaced since, and with the patched values in place of those sent. Answers
   * false when one is in a format that this release does not read, and is left as it is.
   */
  private async trimQueue(): Promise<boolean> {
    let all = true;
    const ledger = await this.ledger(true);
    for (const [name, waiting] of ledger.outgrown()) {
      const bytes = await readFile(join(this.dir, name)).catch((error: NodeJS.ErrnoException) => {
        // Its last document was settled meanwhile.
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (!bytes) continue;
      if (!readsQueueFormat(queueFormat(bytes))) {
        all = false;
        continue;
      }
      const file = JSON.parse(bytes.toString()) as {
        documents: Record<
          string,
          { fields?: Record<string, FieldValue>; content?: { views?: { part?: string }[] } }
        >;
        sourcePaths?: Record<string, string>;
      };
      for (const part of [file.documents, file.sourcePaths ?? {}])
        for (const id of Object.keys(part)) if (!waiting.has(id)) delete part[id];
      for (const [id, patched] of waiting) {
        const sent = file.documents[id];
        if (sent && patched) sent.fields = { ...sent.fields, ...patched };
      }
      const now = Buffer.from(JSON.stringify(file));
      if (now.equals(bytes)) continue;
      const next = await this.queueFile(now);
      // The media of the documents that still wait stays with them, and the rest goes.
      const parts = Object.values(file.documents).flatMap((doc) =>
        (doc.content?.views ?? []).flatMap((v) => (v.part ? [`${QUEUE_FOLDER}/${v.part}`] : [])),
      );
      const { named, gone } = ledger.refile(name, next, parts);
      await rm(join(this.dir, named ? name : next), { force: true });
      for (const part of gone)
        ledger.write(() => {
          if (!ledger.named(part)) rmSync(join(this.dir, part), { force: true });
        });
    }
    return all;
  }

  /** The formats of the waiting queue files that were looked at. A file never changes. */
  private queueFormats = new Map<string, number>();

  /** The waiting documents whose queue files are in a format this release does not read. */
  async newerWork(collection: string): Promise<IndexStatus["newerWork"]> {
    const seen = new Map<string, number>();
    const formats = new Set<number>();
    let documents = 0;
    for (const waiting of (await this.ledger())?.waitingFiles(collection) ?? []) {
      const { file } = waiting;
      const format = this.queueFormats.get(file) ?? (await queueFormatOf(join(this.dir, file)));
      // Its last document was settled meanwhile.
      if (format === undefined) continue;
      seen.set(file, format);
      if (readsQueueFormat(format)) continue;
      formats.add(format);
      documents += waiting.documents;
    }
    this.queueFormats = seen;
    return documents ? { documents, formats: [...formats].sort((a, b) => a - b) } : undefined;
  }

  /**
   * Deletes the queue files from before `cutoff` that no waiting work names. Answers whether one
   * was left for being too new.
   */
  private async sweepQueue(cutoff: number): Promise<boolean> {
    // A file is written before the ledger names it, so a new one is never a stray, whatever the
    // caller's hurry. What a removed document was sent in went when its work was settled.
    const before = Math.min(cutoff, Date.now() - KEEP_VERSIONS_MS);
    const named = new Set((await this.ledger())?.files() ?? []);
    const folder = join(this.dir, QUEUE_FOLDER);
    let left = false;
    for (const name of await readdir(folder).catch(() => [])) {
      if (named.has(`${QUEUE_FOLDER}/${name}`)) continue;
      const found = await stat(join(folder, name)).catch(() => undefined);
      if (!found) continue;
      if (found.mtimeMs < before) await rm(join(folder, name), { force: true });
      else left = true;
    }
    return left;
  }

  /** Every table but the format record, those of other declared fields and embedders included. */
  private async tablesHeld(): Promise<string[]> {
    const names = await (await this.connection()).tableNames();
    const held: string[] = [];
    for (const name of names)
      if (name !== FORMAT_TABLE && (await this.table(name, "read"))) held.push(name);
    return held;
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
   */
  private async rewrite(): Promise<void> {
    for (const table of await this.tablesHeld()) {
      const t = (await this.table(table, "read"))!;
      const files = [...new Set([...(await this.marked(table)), ...(await this.small(t))])];
      const steps: Rework[] = [];
      for (let i = 0; i < files.length; i += REWRITE_FILES)
        steps.push({ files: files.slice(i, i + REWRITE_FILES) });
      for (const { name, columns } of await t.listIndices())
        steps.push({ index: name, column: columns[0]! });
      steps.push({ settle: true });
      for (const step of steps) await this.rework(t, step);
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

  private indexOf(column: string): Lance.Index {
    const { Index } = this.m.lancedb;
    if (column === "_searchText") return Index.fts(FULL_TEXT);
    if (column === "_row") return Index.bitmap();
    return column.startsWith("vec_") ? this.vectorIndex() : Index.btree();
  }

  /**
   * Deletes every table version replaced before `cutoff`, and the files only they used. Answers
   * whether every version from before `rewritten` is gone, and deletes nothing while one has to
   * stay. Where searches read what the copy holds, they move to a version from after it first.
   */
  private async prune(turn: Turn, cutoff: number, rewritten: number): Promise<boolean> {
    for (let round = 0; round < PRUNE_ROUNDS; round++) {
      if (this.pins && !(await this.copy?.reach())) return false;
      // Every later search reads these versions or newer ones. This waits without the step lock,
      // which a search by example can need.
      await Promise.all(this.reads.keys());
      // Files no version names are deleted here, so no write may be in flight.
      const alone = await this.alone(turn);
      if (alone === false) return false;
      try {
        const cutoffs = new Map<Lance.Table, number>();
        let left = false;
        for (const name of await this.tablesHeld()) {
          const t = (await this.table(name, "read"))!;
          const { versions, first, before } = await this.staying(name, t, cutoff);
          const newest = versions.at(-1)!.version;
          // No save commits meanwhile, and LanceDB always keeps the newest version.
          const at = first >= newest ? cutoff : before;
          // The rewrite's last version, or a later one: those before it can hold what was removed.
          const clean = versions.findLast((v) => v.at <= rewritten)?.version ?? 0;
          left ||= versions.some((v) => v.version < clean && v.at >= at);
          cutoffs.set(t, at);
        }
        if (left) continue;
        for (const [t, at] of cutoffs) await pruneTable(t, at, true);
        return true;
      } finally {
        await alone.release();
      }
    }
    return false;
  }

  async reset(o: { keepVectors: boolean; tree?: string }): Promise<void> {
    await this.guard("modify");
    const names = [this.layout.rowsName, ...(o.keepVectors ? [] : ["vectors"])];
    if (await this.table(this.layout.rowsName, "read"))
      await this.forgetUnused(undefined, o.keepVectors ? o.tree : undefined);
    if (o.tree !== undefined) await this.leaveEarlier([o.tree], o.keepVectors ? o.tree : undefined);
    // What the dropped rows leave behind is recorded before they go, and nothing waits for them.
    await this.commit();
    if (!o.keepVectors) (await this.ledger())?.clearVendorJobs();
    // The record of the embedders is the folder's, wherever it was written.
    for (const name of await this.documentTables())
      if (name !== this.layout.rowsName)
        await (await this.table(name, "modify"))?.delete(`key = ${sqlString(EMBEDDERS_KEY)}`);
    return this.quiet(() => this.drop(names));
  }

  private async drop(names: string[]): Promise<void> {
    // In the ledger first: a reset that is killed in a drop is finished by the next step.
    const ledger = await this.ledger();
    ledger?.write(() => {
      // A save prepared across the drop is judged again.
      ledger.dropping();
      for (const name of names) {
        ledger.fact(HAS + name, false);
        ledger.fact(BESIDE + name, false);
        if (existsSync(join(this.dir, `${name}.lance`))) ledger.fact(DROPPING + name);
      }
    });
    let dropped = false;
    for (const name of names) {
      this.tables.delete(name);
      this.unshow(name);
      const folder = join(this.dir, `${name}.lance`);
      if (
        await stat(folder).then(
          () => true,
          () => false,
        )
      ) {
        await (await this.connection()).dropTable(name).catch(() => undefined);
        await rm(folder, { recursive: true, force: true });
        dropped = true;
      }
    }
    // Else a power cut can bring the tables back.
    if (dropped) await syncFolders(this.dir, this.dir);
    ledger?.write(() => {
      for (const name of names) ledger.fact(DROPPING + name, false);
      // Said by name: a copy of the folder lets go only of a table that a reset dropped.
      ledger.dropped(names);
    });
  }

  /**
   * Drops the tables with a file that is missing or unreadable, so that a rebuild can write
   * them again, and every table when that is the format record. The caller holds the write lock.
   */
  async dropDamaged(): Promise<void> {
    // What is written from here on is looked at anew.
    this.damage = undefined;
    const present = (await readdir(this.dir).catch(() => []))
      .filter((name) => name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
    const drop = new Set<string>();
    const known = [FORMAT_TABLE, this.layout.rowsName, "vectors"];
    for (const name of known) {
      if (!present.includes(name) || drop.has(name)) continue;
      if (!(await this.isDamaged(name)) && !(await this.strays(name))) continue;
      if (name === FORMAT_TABLE) for (const every of present) drop.add(every);
      else drop.add(name);
    }
    // A documents table that is gone altogether is rebuilt from nothing.
    const { rowsName } = this.layout;
    const ledger = await this.bare();
    // One transaction decides it: the documents table goes, and what is dropped.
    ledger.write(() => {
      if (drop.has(rowsName) || !present.includes(rowsName)) ledger.fact(HAS + rowsName, false);
      for (const name of drop) ledger.fact(DROPPING + name);
      if (drop.size) ledger.dropping();
      // A rebuild writes the tables that are gone again from nothing, in a copy of the folder too.
      ledger.dropped(known.filter((name) => !present.includes(name)));
    });
    if (drop.size === 0) return;
    const remove = async () => {
      for (const name of drop) {
        this.tables.delete(name);
        await rm(join(this.dir, `${name}.lance`), { recursive: true, force: true });
      }
      await syncFolders(this.dir, this.dir);
      ledger.write(() => {
        for (const name of drop) ledger.fact(DROPPING + name, false);
        ledger.dropped([...drop]);
      });
      this.db = undefined;
    };
    await this.quiet(remove);
  }

  /**
   * On a server that follows a copy: the tables of the copy that the folder holds, and what is told
   * of a repair. Such a folder has no ledger, and gets none here.
   */
  follows?: {
    readonly tables: Record<string, string>;
    repaired(): Promise<void>;
    unrepaired(): Promise<void>;
  };
  /**
   * Told once when a file of a table is lost or unreadable. A server that writes the index or
   * follows a copy sets it, and without it nothing looks.
   */
  onDamage?: (table: string) => void;
  /** The table whose files were found damaged. */
  damage?: string;
  /** Set by a start that restored a damaged folder from its copy, until all of it was read. */
  unproven = false;
  private looking?: Promise<string | undefined>;

  /** What to do with the index when it is damaged. */
  get remedy(): string {
    if (!this.copy && !this.follows) return REBUILD;
    const rebuild = `${REBUILD[0]!.toLowerCase()}${REBUILD.slice(1)}`;
    if (this.unproven && this.damage !== undefined)
      return `Its copy in the bucket is damaged too. Restore a backup, or ${rebuild}`;
    if (!this.copy || this.copy.savedInCopy)
      return `\`gidx serve\` repairs it from its copy in the bucket and starts again: send the request again in a moment. If this stays, the copy cannot be used either: restore a backup, or ${rebuild}`;
    return `To go back to its copy in the bucket, stop the server and run \`gidx adopt\` with a new, empty folder: the saves that \`copy.lacking\` of the status counts are lost. Or ${rebuild}`;
  }

  /**
   * Called with what a read, a save or the upkeep failed with. When that can come from a damaged
   * file, this looks at the files themselves: a reader whose old version is gone finds the newest
   * one whole. Answers whether the index is damaged.
   */
  async suspect(error: unknown): Promise<boolean> {
    const code = error instanceof GroveIndexError ? error.code : undefined;
    const damage = isDamage(error);
    if (!this.onDamage || this.closed) return false;
    if (!damage && code !== "store_corrupt" && code !== "index_format_unsupported") return false;
    if (this.unproven || this.damage !== undefined) return this.damage !== undefined;
    // An index of another format is no damage, and nothing is written to it.
    if (code === "index_format_unsupported" && !(await lacksFile(this.folderOf(FORMAT_TABLE))))
      return false;
    // A lost file is found by its name. One that cannot be read is found by reading everything.
    this.looking ??= this.look(damage && !/not found/i.test(error.message))
      .then((table) => {
        if (table !== undefined && !this.closed) this.onDamage?.((this.damage = table));
        return table;
      })
      .finally(() => {
        this.looking = undefined;
      });
    return (await this.looking.catch(() => undefined)) !== undefined;
  }

  /** Reads all of a folder that was restored after damage. Fails when it is damaged again. */
  private async prove(): Promise<void> {
    this.damage = await this.look(true);
    if (this.damage !== undefined) {
      await (this.follows ?? this.copy)?.unrepaired().catch(() => {});
      throw new GroveIndexError(
        "store_corrupt",
        "The index was restored from its copy in the bucket and is still damaged.",
        { hint: this.remedy, details: { table: this.damage } },
      );
    }
    await (this.follows ?? this.copy)?.repaired();
    this.unproven = false;
  }

  /** The first table with a file that is lost, or with `read` also with one that cannot be read. */
  private async look(read: boolean): Promise<string | undefined> {
    let found: string | undefined;
    // It is nobody's call, and reads what the folder holds.
    await this.showing.exit(() =>
      finishChanges(async () => {
        if (this.follows) {
          found = await this.followedDamaged(read);
          return;
        }
        // Only the upkeep and a drop of tables delete files, and both hold this lock.
        const timeoutMs = Number.POSITIVE_INFINITY;
        const held = await lock(this.dir, "upkeep", { timeoutMs, signal: this.resting.signal });
        try {
          found = await this.damaged(read);
        } finally {
          held.release();
        }
      }),
    );
    return found;
  }

  /** On a server that follows a copy. A table can be replaced meanwhile, so it looks twice then. */
  private async followedDamaged(read: boolean): Promise<string | undefined> {
    const { follows } = this;
    const { tables } = follows!;
    const found = await this.firstDamaged(Object.keys(tables), read);
    if (found === undefined || isDeepStrictEqual(follows!.tables, tables)) return found;
    return this.firstDamaged(Object.keys(follows!.tables), read);
  }

  private async damaged(read: boolean): Promise<string | undefined> {
    const ledger = await this.bare();
    const dropping = ledger.facts(DROPPING);
    const dropped = [...dropping, ...(JSON.parse(ledger.marks().dropped ?? "[]") as string[])];
    const pins = new Map([...(this.pins ?? [])].filter(([name]) => !dropped.includes(name)));
    const folders = (await readdir(this.dir)).filter((name) => name.endsWith(".lance"));
    const names = new Set([...pins.keys(), ...ledger.facts(HAS)]);
    if (folders.length || names.size) names.add(FORMAT_TABLE);
    // A table that is being made has no version yet.
    for (const folder of folders)
      if (await newest(join(this.dir, folder))) names.add(folder.slice(0, -".lance".length));
    for (const name of dropping) names.delete(name);
    return this.firstDamaged([...names], read, pins);
  }

  private async firstDamaged(
    names: string[],
    read: boolean,
    pins?: Map<string, number>,
  ): Promise<string | undefined> {
    for (const name of names)
      if (await lacksFile(this.folderOf(name), pins?.get(name))) return name;
    for (const name of names) if (await this.strays(name)) return name;
    if (read) for (const name of names) if (await this.isDamaged(name)) return name;
    return undefined;
  }

  /** Whether a table is not the one that the folder's copy holds. Unknown while the bucket is away. */
  private strays(name: string): Promise<boolean> {
    return this.copy?.strays(name).catch(() => false) ?? Promise.resolve(false);
  }

  /** Reads all of a table and its indexes. */
  private async isDamaged(name: string): Promise<boolean> {
    try {
      const t = await (await this.connection()).openTable(name);
      try {
        for await (const _batch of t.query());
        for (const { name: index } of await t.listIndices()) await t.prewarmIndex(index);
      } finally {
        t.close();
      }
      return false;
    } catch (error) {
      if (isDamage(error)) return true;
      throw error;
    }
  }

  async resetOrigin(tree: string, origin: string, o: { keepVectors: boolean }): Promise<void> {
    const scope = `tree = ${sqlString(tree)}`;
    return this.batch(async () => {
      if (await this.table(this.layout.rowsName, "read"))
        await this.forgetUnused(tree, o.keepVectors ? tree : undefined);
      await this.leaveEarlier([tree], o.keepVectors ? tree : undefined);
      const { rowsName } = this.layout;
      // A collection can hold more documents than one commit should name, so each page is one.
      const paged = {
        removePaths: (tree: string, paths: string[]) =>
          this.removePaths(tree, paths).then(() => this.commit()),
        removeSources: (tree: string, paths: string[]) =>
          this.removeSources(tree, paths).then(() => this.commit()),
        sourcePaths: (tree: string, origin: string) => this.sourcePaths(tree, origin),
      };
      await resetOriginPaths(
        paged,
        tree,
        origin,
        this.paths(rowsName, this.parts(scope)!),
        async (paths) => {
          const keep = new Set<string>();
          const where = `${scope} AND _origin != ${sqlString(origin)} AND path IN (${sqlList(paths)})`;
          for await (const page of this.paths(rowsName, where)) {
            for (const path of page) keep.add(path);
          }
          return keep;
        },
        // What the cached vectors leave in their files is recorded before they go.
        () => this.commit().then(() => this.clearBuild(tree, o)),
      );
    });
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    return this.batch(async () => {
      await this.forgetUnused(tree, o.keepVectors ? tree : undefined);
      // This takes the collection's parts, documents and build record.
      await this.change((changes) => changes.remove({ tree }));
      // What the cached vectors leave in their files is recorded before they go.
      await this.commit();
      await this.clearBuild(tree, o);
    });
  }

  private async clearBuild(tree: string, o: { keepVectors: boolean }): Promise<void> {
    await this.clearBuiltFrom(tree);
    if (!o.keepVectors) {
      const own = `starts_with(embedder, ${sqlString(cachePrefix(tree))})`;
      await this.deleteFrom("vectors", own);
      (await this.ledger())?.clearVendorJobs(cachePrefix(tree));
    }
  }

  /** Closes the open tables and the connection. */
  close(): void {
    this.closed = true;
    void this.copy?.close();
    clearTimeout(this.tendTimer);
    this.open?.close();
    this.open = undefined;
    this.opened = undefined;
    this.book = undefined;
    const shown = [...this.shown.values()].map(({ t }) => t);
    this.shown.clear();
    for (const opened of [...this.tables.values(), ...shown, this.db]) {
      try {
        opened?.close();
      } catch (error) {
        // A read that failed can leave another running, and LanceDB then refuses to close what it
        // uses. That error would hide the first; the process's end closes the rest.
        if (!/while another borrow is active/.test(String(error))) throw error;
      }
    }
    this.tables.clear();
    this.db = undefined;
  }
}
