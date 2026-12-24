/**
 * The LanceDB store. In a folder: one documents table per set of embedders (`documents-table.ts`),
 * which a save changes in one commit. In a bucket: one rows table per set of embedders, with its
 * own `sources` table for freshness and `built` table recording what each tree's rows were built
 * from, and an `embedders` table. Both: one `vectors` table caching vectors by content and
 * embedder. Other embedders mean fresh tables, rebuilt from the source. LanceDB is pinned exactly
 * and imported only after the platform check.
 *
 * Filesystem writers hold the package write lock. Remote writers acquire a fenced lease.
 * Reads never create, repair or write anything.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { CANARY_VIEW } from "./canary.ts";
import {
  connectBucket,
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
import { halfMade } from "./half-made.ts";
import type { CopySettings, FolderCopy } from "./folder-copy.ts";
import { Ledger } from "./ledger.ts";
import { type Held, lock, tryLock } from "./ledger-lock.ts";
import { s3Root } from "./lease.ts";
import { checkDeadline, finishChanges, publishChanges, readStart } from "./deadline.ts";
import {
  fingerprint,
  REPLACED_KEEP_MS,
  type Removal,
  type RemovalStatus,
  removalStatus,
} from "./removal.ts";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, opendir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type * as Arrow from "apache-arrow";
import { arrowTable } from "./arrow-table.ts";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError, isDamage } from "./errors.ts";
import { defaultCacheLimit } from "./memory.ts";
import { tellingWords } from "./common-words.ts";
import { plainWords, queryText } from "./portable.ts";
import type { CommitLayout, CommitStep } from "./commit-intent.ts";
import { ACTIVE, type IngestState, isOpen } from "./ingest-ledger.ts";
import { LanceCommit } from "./lance-commit.ts";
import { readLease } from "./lease.ts";
import type { Retention } from "./hosted/route.ts";
import {
  applyFormat,
  checkFormat,
  ADOPTING,
  FOLDER_FORMAT_VERSION,
  FORMAT_TABLE,
  FORMAT_VERSION,
  formatRecord,
  type IndexFormat,
  initializeFormat,
  unsupportedFormat,
} from "./index-format.ts";
import { assertSupportedPlatform } from "./platform.ts";
import { sha256Hex } from "./source.ts";
import {
  checkFields,
  FIXED_COLUMNS,
  type FilterTerm,
  type EraseOptions,
  type RowName,
  resetOriginPaths,
  VECTOR_COLUMN_PREFIX,
} from "./store.ts";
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
  /** Object-store options shared by LanceDB and the lease journal. */
  storageOptions?: Record<string, string>;
  /** The location is an object-store URI, not a local folder: table presence comes from the connection. */
  remote?: boolean;
  /**
   * A folder that keeps a bucket's tables, for an index that is built on disk and then copied into
   * a bucket. A folder and a bucket keep an index differently, so neither opens the other's.
   */
  bucketTables?: boolean;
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
 * `FORMAT_VERSION` with it, and bring older indexes along: see `test/index-layout.test.ts`.
 */
const LAYOUT = "5";
/** The same for a folder's tables. */
const FOLDER_LAYOUT = "6";

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/** The rows table's vector column of the space `id`: readable, and unique per id through its hash. */
const vectorColumn = (id: string): string =>
  `${VECTOR_COLUMN_PREFIX}${safe(id)}_${sha256Hex(id).slice(0, 12)}`;

type TableKey = { id: string; revision: string };

/** LanceDB takes 128 characters: the longest prefix and the hash leave this much for the model. */
const NAME_LIMIT = 128 - "sources_".length - 13;
const DOCUMENTS = "documents_";

const tableSuffix = (embedders: TableKey[], layout = LAYOUT, prefix = "sources_"): string => {
  const hash = sha256Hex(
    JSON.stringify({ layout, spaces: embedders.map((e) => [e.id, e.revision]) }),
  );
  const first = embedders[0];
  const name = `${safe(first?.id ?? "")}_${safe(first?.revision ?? "")}`;
  return `${name.slice(0, NAME_LIMIT + "sources_".length - prefix.length)}_${hash.slice(0, 12)}`;
};

/** A folder's documents table: `documents_<id>_<revision>_<hash of every space and the layout>`. */
export function documentsTableName(embedders: TableKey[]): string {
  return `${DOCUMENTS}${tableSuffix(embedders, FOLDER_LAYOUT, DOCUMENTS)}`;
}

/** `rows_<id>_<revision>_<hash of every space and the layout>`, safe for a table name. */
export function rowsTableName(embedders: TableKey[]): string {
  return `rows_${tableSuffix(embedders)}`;
}

/**
 * `sources_…` and `built_…`: freshness and built-from belong to one rows table, so one
 * embedder's index is never judged by what another indexed.
 */
export function sourcesTableName(embedders: TableKey[]): string {
  return `sources_${tableSuffix(embedders)}`;
}

export function builtTableName(embedders: TableKey[]): string {
  return `built_${tableSuffix(embedders)}`;
}

/** The table recording which embedders made the store's vectors, one row per space in order. */
const EMBEDDER_TABLE = "embedders";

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

function tableLayout({ embedders, fields }: CommitLayout, documents = false) {
  return {
    /** Whether the rows are a folder's documents table, which holds what the other tables do. */
    documents,
    rowsName: documents ? documentsTableName(embedders) : rowsTableName(embedders),
    sourcesName: sourcesTableName(embedders),
    builtName: builtTableName(embedders),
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
/** How many batches a bucket takes before its replaced versions are deleted. */
const PRUNE_WRITES = 25;
const FORGET_BATCH = 256;
/** The files with removed rows that one step of a removal writes again. */
const REWRITE_FILES = 32;
/** One step of taking removed rows out of a table's files. */
type Rework = { files: string[] } | { index: string; column: string } | { settle: true };
/** How long the vectors a rebuild needs again are kept for one that never ends. */
const REBUILD_MS = 24 * 60 * 60_000;
const REMOVALS_TABLE = "removals";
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
      (typeof value === "string" ? 2 * value.length : Array.isArray(value) ? 4 * value.length : 8),
    0,
  );

const removalRecord = ({ id, at, rewrittenAt, ...details }: Removal) => ({
  id,
  at,
  rewrittenAt,
  details: JSON.stringify(details),
});

const pathsWhere = (tree: string, paths: string[]) =>
  `tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`;

/** What a look at the list of tables is kept under. */
const TABLES = "";
const MEDIA_KINDS: readonly string[] = ["image", "audio", "video"];

/**
 * The vectors a column holds before it gets a vector index. A search compares fewer than this one
 * by one, which is as fast and misses nothing.
 */
const VECTOR_INDEX_ROWS = 10_000;
/**
 * The same for a bucket, where a search without an index reads every vector from it, each time.
 * LanceDB's cache holds an index but not a column.
 */
const BUCKET_VECTOR_INDEX_ROWS = 256;
/**
 * How much of a vector index a search reads, from 0 to 1, when no filter or kind applies or they
 * keep most rows: the groups nearest the question, which hold nearly all of the nearest rows.
 */
const SEARCH_EFFORT = 0.9;
/**
 * The share of the rows that a filter and the kinds searched keep from which they count as keeping
 * most. With fewer a search reads every group, as the nearest rows left may lie in any of them.
 */
const BROAD_FILTER = 0.5;
/** The filters whose counts are kept between two writes. */
const COUNTED_FILTERS = 1024;

/** A smaller table of a bucket is read whole faster than through an index of ids. */
const SCALAR_INDEX_ROWS = 1000;

/** The columns of a `RowName`. */
const NAME_COLUMNS = ["key", "tree", "id", "path", "view", "viewKind"] as const;

/** How many small files a table gathers before they are merged. Each write adds one. */
const SMALL_FILES = 32;
/**
 * The same in a bucket, where a lookup opens each of them with requests of its own. A merge also
 * writes the table's text and scalar indexes again, so a larger table gathers more, up to
 * `SMALL_FILES`.
 */
const BUCKET_SMALL_FILES = 8;
const BUCKET_ROWS_PER_FILE = 4096;
const bucketSmallFiles = (rows: number) =>
  Math.min(SMALL_FILES, Math.max(BUCKET_SMALL_FILES, rows / BUCKET_ROWS_PER_FILE));

/** Each write to a folder adds a part to a vector index. A search reads them all, so past this many it is built again. */
const INDEX_PARTS = 32;

/** The rows that may always wait outside an index, however small it is. */
const WAITING_ROWS = 1000;
/**
 * The same in a bucket, where each search reads the waiting rows again, and the share of the indexed
 * rows that may wait in a larger table. Bringing the indexes up to date adds a part to a vector
 * index, and past `INDEX_PARTS` it is built again.
 */
const BUCKET_WAITING_ROWS = 256;
const BUCKET_WAITING_SHARE = 1 / 128;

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
 * Compacts a filesystem table, brings its indexes up to date and removes the versions replaced
 * before `KEEP_VERSIONS_MS`. With `lazily`, only once the rows outside the first index pass a
 * quarter of those in it, so many small writes rewrite an amount of data proportional to the table.
 */
async function compact(
  t: Lance.Table,
  lazily = false,
  replacedBefore = Date.now() - KEEP_VERSIONS_MS,
): Promise<void> {
  if (lazily) {
    const [index] = await t.listIndices();
    const stats = index && (await t.indexStats(index.name));
    if (stats && !behind(stats)) return;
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
    for (const { columns, indexType } of await t.listIndices())
      if (indexType === "IvfFlat") await touchVector(t, columns[0]!);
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

/**
 * The rows that may wait outside a folder's text index. A search compares them one by one, so
 * they are found all the same; past this many the upkeep takes them in.
 */
const UNINDEXED_ROWS = 10_000;
/** What SQLite's file beside the ledger grows to before it is folded in: 1,000 pages of 4 KiB. */
const LEDGER_ROOM = 4 * 1024 * 1024;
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

const fullDisk = (dir: string, free: number, needed: number) =>
  new GroveIndexError("disk_full", `The disk of the index folder ${dir} is almost full.`, {
    hint: "Free some space or grow the disk, then send the documents again. Searches and removals go on.",
    details: { path: dir, freeBytes: free, neededBytes: needed },
  });

/** Deletes the versions replaced before `cutoff` and changes nothing else. */
async function pruneTable(t: Lance.Table, cutoff: number): Promise<void> {
  await pastNoVectors(t, () =>
    t.optimize({
      cleanupOlderThan: new Date(cutoff),
      // A write that was cut off leaves files no version names. The caller is the only writer.
      deleteUnverified: true,
      // No fragment is this small, so none is merged.
      compactionOptions: { targetRowsPerFragment: 1, maxSourceRows: 1 },
    }),
  );
}

export class LanceStore implements Store {
  readonly pendingHashes: NonNullable<Store["pendingHashes"]> = new WeakMap();
  readonly dir: string;
  private readonly m: LanceModules;
  private readonly layout: ReturnType<typeof tableLayout>;
  private readonly storageOptions: Record<string, string> | undefined;
  private readonly remote?: LanceCommit;
  private db: Lance.Connection | undefined;
  private readonly tables = new Map<string, Lance.Table>();
  /**
   * The collections known to live in this store's tables: they hold documents, or a rebuild has
   * begun to fill them. Every write asks, and looking costs a store in a bucket several requests.
   */
  readonly settled = new Set<string>();
  private readonly options: Pick<LanceStoreOptions, "lockTimeoutMs" | "freeBytes">;

  /** Whether the index is kept as a folder: one documents table and a ledger beside it. */
  get folder(): boolean {
    return this.layout.documents;
  }

  /** The folder's copy in a bucket, when this program publishes it. */
  copy?: FolderCopy;

  /** Has this program publish the folder's copy in a bucket. */
  async publishTo(settings: CopySettings): Promise<void> {
    const { FolderCopy } = await import("./folder-copy.ts");
    this.copy = await FolderCopy.open(this.dir, await this.ledger(true), settings, (versions) =>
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
    { t: Lance.Table; version?: number; at?: number; moving: Promise<void> }
  >();
  private readonly showing = new AsyncLocalStorage<true>();

  /** States the version of each table that the folder's copy holds. */
  private show(versions: Map<string, number>) {
    this.pins = versions;
  }

  /** Runs a search or another read of a caller, which sees what the folder's copy holds. */
  published<T>(work: () => Promise<T>): Promise<T> {
    return this.pins ? this.showing.run(true, work) : work();
  }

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
      own.at = undefined;
    });
    const moved = own.moving;
    own.moving = moved.catch(() => {});
    await moved;
    return own.t;
  }

  /**
   * The upkeep deletes no version made at or after this time: the versions searches read, which
   * stay until the copy holds a newer one.
   */
  private async keptFrom(cutoff: number): Promise<number> {
    for (const name of this.pins?.keys() ?? []) {
      const held = (await this.shownTable(name)) && this.shown.get(name)!;
      if (!held) continue;
      held.at ??= (await held.t.listVersions())
        .find(({ version }) => version === held.version)
        ?.timestamp.getTime();
      // A second less: a version made in the same moment stays.
      cutoff = Math.min(cutoff, (held.at ?? 0) - 1000);
    }
    return cutoff;
  }

  private book?: Promise<Ledger>;

  /**
   * The folder's ledger. A read of a folder that has none yet gets nothing and makes nothing; a
   * write makes it, and a ledger that is new beside documents goes on from their numbers.
   */
  async ledger(write: true): Promise<Ledger>;
  async ledger(write?: boolean): Promise<Ledger | undefined>;
  async ledger(write = false): Promise<Ledger | undefined> {
    if (!this.layout.documents) throw new Error("Only an index in a folder keeps a ledger.");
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

  /** The ledger before the documents are read, for what must work in a folder with damage. */
  private bare(): Promise<Ledger> {
    this.opened ??= (async () => {
      await mkdir(this.dir, { recursive: true });
      await refuseNetworkDrive(this.dir);
      return new Ledger(this.dir);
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
    if (!this.layout.documents || name !== this.layout.rowsName || this.opening) return false;
    return (await this.ledger())?.facts(HAS).includes(name) ?? false;
  }

  /** Whether a reset is dropping this table, or was killed while it did. */
  private async dropping(name: string): Promise<boolean> {
    if (!this.layout.documents || !existsSync(join(this.dir, "ledger.db"))) return false;
    return (await this.bare()).facts(DROPPING).includes(name);
  }

  /** Finishes the drop of tables that a reset was killed in. Called with the step lock held. */
  private async finishDrops(): Promise<void> {
    if (!this.layout.documents || !existsSync(join(this.dir, "ledger.db"))) return;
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

  /** The step lock this store holds, if it does. */
  private slot?: { held: Held };

  /**
   * Takes the folder's step lock, which the operating system holds: one program writes at a time,
   * and a killed one frees it at once. Fails with `store_locked` after the lock timeout.
   */
  async hold(o: { signal?: AbortSignal } = {}): Promise<{ release(): Promise<void> }> {
    await mkdir(this.dir, { recursive: true });
    const held = this.took(await lock(this.dir, "step", { timeoutMs: this.lockTimeoutMs, ...o }));
    try {
      await this.finishDrops();
    } catch (error) {
      await held.release();
      throw error;
    }
    return held;
  }

  /** As `hold`, or nothing when another program holds the lock or waits for it. */
  async tryHold(): Promise<{ release(): Promise<void> } | undefined> {
    await mkdir(this.dir, { recursive: true });
    const held = tryLock(this.dir, "step");
    return held && this.took(held);
  }

  private took(held: Held) {
    const slot = { held };
    this.slot = slot;
    return {
      release: async () => {
        if (this.slot === slot) this.slot = undefined;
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
    slot.held = await lock(this.dir, "step", { timeoutMs: this.lockTimeoutMs });
  }

  private readonly numbering = new AsyncLocalStorage<Numbering>();

  /**
   * Runs a write that is not queued, such as a refresh from a source, under one number taken
   * before the source is read: what a newer save stored meanwhile stays. When a removal was made
   * meanwhile, the write begins again under a new number. The work first runs without a number,
   * and one that finds nothing to write takes none and writes nothing.
   */
  async numbered<T>(work: () => Promise<T>): Promise<T> {
    if (!this.layout.documents || this.numbering.getStore()) return work();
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

  /** The bytes of the documents table and of its indexes, as last measured. */
  private usage?: { table: number; indexes: number };

  private async measured() {
    const root = join(this.dir, `${this.layout.rowsName}.lance`);
    this.usage ??= {
      table: await folderBytes(root),
      indexes: await folderBytes(join(root, "_indices")),
    };
    return this.usage;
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
    const needed = bytes + LEDGER_ROOM + (await this.measured()).indexes;
    const free = await this.free();
    if (free < needed) throw fullDisk(this.dir, free, needed);
  }

  /** The disk's free bytes, and whether they are fewer than one upkeep of the table can need. */
  async disk(): Promise<{ freeBytes: number; low: boolean } | undefined> {
    if (!this.layout.documents || !existsSync(this.dir)) return undefined;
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
    this.layout = tableLayout(origin, !options.remote && !options.bucketTables);
    this.storageOptions = options.storageOptions;
    this.options = { lockTimeoutMs: options.lockTimeoutMs, freeBytes: options.freeBytes };
    if (options.remote) {
      this.remote = new LanceCommit(
        dir,
        options.storageOptions ?? {},
        () => this.connection(),
        (step, guard, layout) => this.apply(step, guard, layout),
        () => this.format(),
        origin,
        (name) => this.looks.delete(name),
        // The others tell a reader that these are written.
        (name) => ["vectors", this.layout.rowsName, this.layout.sourcesName].includes(name),
      );
    }
  }

  /**
   * Opens the store at `dir` without writing. On darwin-x64 it refuses with
   * `platform_unsupported` before LanceDB is imported.
   */
  static async open(dir: string, options: LanceStoreOptions): Promise<LanceStore> {
    if (!options.remote && existsSync(join(dir, ADOPTING)))
      throw new GroveIndexError(
        "store_settings_invalid",
        `The folder ${dir} was not taken over completely: the adopt command ended early.`,
        { hint: "Run `gidx adopt` on the folder again." },
      );
    assertSupportedPlatform(options.platform);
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
    // close a table in use. A table is freed when the last read lets go of it.
    this.tables.clear();
    this.stored.clear();
    this.db = undefined;
    this.usage = undefined;
    shared = undefined;
  }

  private schemas(name: string, layout = this.layout): Arrow.Schema {
    const { Schema, Field, Utf8, Float32, Float64, FixedSizeList, List } = this.m.arrow;
    const str = (n: string, nullable = true) => new Field(n, new Utf8(), nullable);
    const num = (n: string) => new Field(n, new Float64(), false);
    const vec = (n: string, dimension: number) =>
      new Field(n, new FixedSizeList(dimension, new Field("item", new Float32(), true)), true);
    if (name === layout.rowsName) {
      // Only a part has these, and a documents table holds other rows too.
      const part = !layout.documents;
      return new Schema([
        str("key", false),
        ...(layout.documents
          ? [
              ...RECORD_COLUMNS.slice(0, -1).map((n, i) => str(n, i > 0)),
              new Field("_seq", new Float64(), true),
            ]
          : []),
        str("tree", !part),
        str("id", !part),
        str("uri", !part),
        str("path", !part),
        str("sha256", !part),
        str("view"),
        str("viewKind", !part),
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
    if (name === layout.sourcesName) {
      return new Schema([
        str("tree", false),
        str("path", false),
        str("origin", false),
        str("version", false),
        str("sha256", false),
        str("meta", false),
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
    if (name === "jobs") {
      return new Schema([
        str("sha256", false),
        str("view", false),
        str("embedder", false),
        str("job", false),
        str("segments"),
      ]);
    }
    if (name === "ingest") {
      return new Schema([
        num("sequence"),
        str("job", false),
        str("collection", false),
        str("id", false),
        str("operation", false),
        str("format", false),
        str("embedder", false),
        str("sha256"),
        str("state", false),
        num("attempts"),
        num("retryAt"),
        num("createdAt"),
        num("stagedBytes"),
        num("open"),
        str("error"),
        str("details"),
      ]);
    }
    if (name === EMBEDDER_TABLE) {
      return new Schema([
        num("position"),
        str("id", false),
        str("revision", false),
        num("dimension"),
        str("retention"),
        str("localEndpoint"),
      ]);
    }
    if (name === REMOVALS_TABLE) {
      return new Schema([str("id", false), num("at"), num("rewrittenAt"), str("details", false)]);
    }
    if (name !== layout.builtName) throw new Error("Unknown Lance table layout");
    return new Schema([str("tree", false), str("head", false), str("at", false)]);
  }

  async ready(): Promise<boolean> {
    try {
      if (this.remote) await (await this.connection()).tableNames();
      else await (await opendir(this.dir)).close();
      return true;
    } catch {
      return false;
    }
  }

  async warm(signal?: AbortSignal): Promise<void> {
    for (const name of [...this.ownTables, "vectors", ...(this.layout.documents ? [] : ["jobs"])]) {
      checkDeadline();
      signal?.throwIfAborted();
      await this.table(name, "read");
    }
    this.warmed = true;
    // Only a faster start: a search reads what is missing itself, and says so if it cannot.
    await this.prewarm().catch(() => {});
  }

  /** The tables of this store's embedders that hold its documents and what is recorded of them. */
  private get ownTables(): string[] {
    const { documents, rowsName, sourcesName, builtName } = this.layout;
    return documents ? [rowsName] : [rowsName, sourcesName, builtName, EMBEDDER_TABLE];
  }

  /** Keeps the parts among the rows `where` matches: a folder's table holds other rows too. */
  private parts(where?: string): string | undefined {
    if (!this.layout.documents) return where || undefined;
    return where ? `${PARTS} AND (${where})` : PARTS;
  }

  /** How many parts of documents the rows hold, or how many of them `where` leaves. */
  private countParts(t: Lance.Table, where?: string): Promise<number> {
    return t.countRows(this.parts(where));
  }

  /** Whether this store was asked to be fast before its first search, as a server's is. */
  private warmed = false;
  private prewarming?: Promise<void>;
  private prewarmAgain = false;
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

  /** Loads changed indexes beside the reads and writes. Without it the next search reads them itself. */
  private prewarmSoon(): void {
    if (!this.remote || !this.warmed) return;
    this.prewarmAgain = true;
    this.prewarming ??= (async () => {
      while (this.prewarmAgain && this.warmed) {
        this.prewarmAgain = false;
        try {
          // A caller that stops waiting does not stop this.
          await publishChanges(() => this.prewarm());
        } catch {}
      }
      this.prewarming = undefined;
    })();
  }

  private async connection(): Promise<Lance.Connection> {
    checkDeadline();
    const { lancedb } = this.m;
    // In a bucket every look costs a request, so `latest` decides when to.
    this.db ??= await (this.remote
      ? connectBucket(lancedb, this.dir, this.storageOptions ?? {}, sharedSession(lancedb))
      : connectFolder(lancedb, this.dir, sharedSession(lancedb)));
    checkDeadline();
    return this.db;
  }

  /** The format of an index that is kept as this store keeps it. */
  private get formatVersion(): number {
    return this.layout.documents ? FOLDER_FORMAT_VERSION : FORMAT_VERSION;
  }

  format(): Promise<IndexFormat | undefined> {
    return this.guard("read");
  }

  private async guard(mode: Mode): Promise<IndexFormat | undefined> {
    // Listing local tables through a connection would create a missing root on read.
    const names = this.remote
      ? await this.tableNames()
      : (
          await readdir(this.dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          })
        )
          .filter((entry) => entry.isDirectory() && entry.name.endsWith(".lance"))
          .map((entry) => entry.name.slice(0, -6));
    if (this.remote && names.includes(FORMAT_TABLE))
      return this.look(FORMAT_TABLE, async () => {
        await this.latest(FORMAT_TABLE);
        try {
          return await checkFormat(await this.connection(), false, this.tables);
        } catch (error) {
          // The first write makes this table before any other.
          const { cause } = error as Error;
          if (names.length === 1 && (await this.halfMade(cause, FORMAT_TABLE))) return undefined;
          throw error;
        }
      });
    if (names.includes(FORMAT_TABLE))
      return checkFormat(await this.connection(), mode !== "read", this.tables, this.formatVersion);
    this.tables.delete(FORMAT_TABLE);
    if (names.length) throw unsupportedFormat();
    if (this.remote || mode !== "write") return undefined;

    // Lance creates a visible directory before committing its first manifest. Publish both
    // together so concurrent readers see either a new root or a complete format record.
    this.db = undefined;
    await mkdir(this.dir, { recursive: true });
    const staging = await mkdtemp(join(this.dir, ".format-"));
    try {
      const db = await connectFolder(this.m.lancedb, staging, sharedSession(this.m.lancedb));
      let record: IndexFormat;
      try {
        record = await initializeFormat(db, formatRecord(this.formatVersion));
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
  private async table(name: string, mode: Mode): Promise<Lance.Table | undefined> {
    checkDeadline();
    if (this.remote) return this.remoteTable(name, mode);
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
    if (name === this.layout.rowsName) this.stored.clear();
    // A table the folder has had and no reset dropped, as LanceDB says of one it cannot find:
    // reported as damage when it is gone altogether or has no version left. One that lost the
    // folder of its versions is made again.
    if ((versions !== undefined || !existsSync(folder)) && (await this.has(name)))
      throw new Error(`Not found: ${folder}/_versions`);
    if (mode !== "write") return undefined;
    await rm(folder, { recursive: true, force: true });
    if (name === this.layout.rowsName && !this.layout.documents) {
      this.tables.delete(this.layout.sourcesName);
      await rm(join(this.dir, `${this.layout.sourcesName}.lance`), {
        recursive: true,
        force: true,
      });
    }
    // The removed tables are gone from the disk before new ones take their place.
    await syncFolders(this.dir, this.dir);
    // A deleted store folder leaves the connection pointing at nothing; connect afresh.
    this.db = undefined;
    const t = await (await this.connection()).createEmptyTable(name, this.schemas(name), {
      mode: "overwrite",
    });
    // Two merges that overlap can then never leave one key twice.
    if (name === this.layout.rowsName && this.layout.documents)
      await t.setUnenforcedPrimaryKey("key");
    this.tables.set(name, t);
    return t;
  }

  private async openTable(name: string): Promise<Lance.Table> {
    const t = await (await this.connection()).openTable(name);
    // A field declared with another type is refused before anything is written.
    if (name === this.layout.rowsName)
      await this.missing(t).catch((error) => {
        t.close();
        throw error;
      });
    // Another read can have opened it meanwhile.
    const other = this.tables.get(name);
    if (other) t.close();
    else this.tables.set(name, t);
    return other ?? t;
  }

  /** What this store last saw of its bucket, by table, and when it began to look. */
  private readonly looks = new Map<string, { at: number; seen: Promise<unknown> }>();

  /**
   * Looks at the bucket, unless a look answers for this read already: one begun since the read
   * began, or since this store has held the lease without which nobody writes. A step this store
   * applies, or a table it puts back, ends what was seen of that table.
   */
  private look<T>(what: string, now: () => Promise<T>): Promise<T> {
    const known = this.looks.get(what);
    const since = Math.min(readStart() ?? Infinity, this.remote?.heldSince ?? Infinity);
    if (known && known.at >= since) return known.seen as Promise<T>;
    const own = { at: performance.now(), seen: now() };
    this.looks.set(what, own);
    own.seen.catch(() => {
      if (this.looks.get(what) === own) this.looks.delete(what);
    });
    return own.seen;
  }

  private tableNames(): Promise<string[]> {
    return this.look(TABLES, async () => (await this.connection()).tableNames());
  }

  /** The open handle, if any, moved to the table's latest version. */
  private async latest(name: string): Promise<Lance.Table | undefined> {
    const open = this.tables.get(name);
    await open?.checkoutLatest();
    return open;
  }

  private async remoteTable(name: string, mode: Mode): Promise<Lance.Table | undefined> {
    const open = () =>
      this.look(name, async () => (await this.latest(name)) ?? this.openTable(name));
    // Most reads need these, so they are looked at together, while the format is.
    const { rowsName, sourcesName, builtName } = this.layout;
    for (const common of [rowsName, sourcesName, builtName, EMBEDDER_TABLE])
      if (this.tables.has(common)) this.look(common, () => this.latest(common)).catch(() => {});
    await this.guard(mode);
    checkDeadline();
    if ((await this.tableNames()).includes(name))
      try {
        return await open();
      } catch (error) {
        if (mode === "write") throw error;
        // Its writer may have gone on since: then the table opens now.
        if (!(await this.halfMade(error, name))) return await open();
      }
    checkDeadline();
    this.tables.delete(name);
    if (name === this.layout.rowsName) this.stored.clear();
    if (mode === "write") throw new Error("Remote creation requires a commit intent");
    return undefined;
  }

  private async halfMade(error: unknown, name: string): Promise<boolean> {
    if (!this.remote) return false;
    const root = s3Root(this.dir, this.storageOptions ?? {});
    try {
      return await halfMade(error, name, root);
    } finally {
      root.client.destroy();
    }
  }

  private scalarColumns(name: string, layout = this.layout): string[] {
    if (name === layout.rowsName)
      return [
        "tree",
        "key",
        "id",
        "uri",
        "path",
        "sha256",
        "viewKind",
        ...(layout.documents ? ["_row", "_origin"] : []),
      ];
    if (name === layout.sourcesName) return ["tree", "path", "origin"];
    if (name === "vectors" || name === "jobs") return ["embedder", "sha256"];
    if (name === "ingest") return ["job", "sequence", "id", "state", "open"];
    return [];
  }

  async batch(work: (recovered?: boolean) => Promise<void>): Promise<void> {
    const run = async (recovered?: boolean) => {
      this.removing = undefined;
      try {
        await work(recovered);
      } finally {
        this.removing = undefined;
      }
    };
    if (this.remote) return this.remote.batch(() => run(true));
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
   * its removed rows leave behind. What follows a save does this first: the upkeep, and the write
   * of another table that says the save is done.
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
    if (this.layout.documents && (!changes.empty || changes.removals.size)) this.writes();
    const removals = [...changes.removals.values()];
    const recorded = () => {
      for (const removal of removals)
        if (changes.removals.get(removal.id) === removal) changes.removals.delete(removal.id);
    };
    if (!this.layout.documents) {
      await this.mergeInto(REMOVALS_TABLE, removals.map(removalRecord));
      return recorded();
    }
    if (changes.empty && !removals.length) return;
    const ledger = await this.ledger(true);
    const numbers = this.numbering.getStore();
    if (numbers?.strict) await this.yieldToNewer(changes, numbers.seq, ledger);
    const seq = numbers?.seq ?? ledger.next();
    // Before the rows go: a kill after the commit must not leave their copies unrecorded.
    if (removals.length || changes.removesDocuments) {
      const files = ledger.write(() => {
        for (const removal of removals) ledger.erasure(removal.id, removal);
        if (!changes.removesDocuments) return [];
        ledger.removal(seq);
        // A step's removal has replaced the older waiting work already, when it was queued. One
        // made outside the queue does it here, or an older save that waits would bring back
        // what it removed.
        if (numbers && !numbers.strict) return [];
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
    if (records.length) await this.room(records.reduce((sum, record) => sum + sizeOf(record), 0));
    const t = await this.table(name, records.length ? "write" : "modify");
    if (!t) return written();
    if (records.length) {
      // The table is there, and from here a missing one is damage. Before the rows, or a kill
      // after them would let a table lost later pass for an empty index. Read each time:
      // another program may have reset it.
      if (!ledger.facts(HAS).includes(name)) ledger.fact(HAS + name);
      // Before the first rows, so that no kill leaves rows that a search by words cannot find.
      // Rows are found outside the indexes until the upkeep takes them in.
      await this.addFields(t);
      const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
      for (const column of [...this.scalarColumns(name), "_searchText"])
        if (!have.has(column)) await t.createIndex(column, { config: this.indexOf(column) });
    }
    for (let tries = 1; ; tries++) {
      try {
        if (!records.length) await t.delete(where!);
        else {
          await this.addFields(t);
          for (const record of records)
            record._seq = numbers?.seqs?.get(record.path as string) ?? seq;
          // A record that leaves a column out would make the merge one of some columns, which
          // is slower.
          const schema = await t.schema();
          const blank = Object.fromEntries(schema.fields.map((field) => [field.name, null]));
          const data = await arrowTable(
            this.m.lancedb,
            records.map((record) => ({ ...blank, ...record })),
            schema,
          );
          const takesOut = await this.takesOut(t, where, bounded, records);
          await merge(t, "key", takesOut ? where : undefined).execute(data);
        }
        break;
      } catch (error) {
        if (!isConflict(error) || tries >= CONFLICT_TRIES) throw error;
        await t.checkoutLatest();
      }
    }
    // Only now: a merge that failed leaves its changes with the save.
    written();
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

  /** Where the bucket's other objects live, when the store is one. */
  get bucket() {
    return this.remote && { uri: this.dir, options: this.storageOptions ?? {} };
  }

  get usesLease(): boolean {
    return this.remote !== undefined;
  }

  // The S3 lease excludes other holders, not overlapping operations on this same handle.
  private writer?: Promise<void>;

  get writing(): boolean {
    return this.writer !== undefined;
  }

  async writerSlot() {
    const previous = this.writer;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.writer = promise;
    await previous;
    this.remote?.begin();
    return {
      release: async () => {
        if (this.writer === promise) this.writer = undefined;
        this.remote?.end();
        resolve();
      },
    };
  }

  async releaseLease(): Promise<void> {
    await this.writer;
    await this.remote?.release();
  }

  private async apply(
    step: CommitStep,
    guard: () => number,
    origin?: CommitLayout,
  ): Promise<boolean | number> {
    try {
      return await this.applied(step, guard, origin);
    } finally {
      this.looks.delete(step.table);
      if (step.kind === "create") this.looks.delete(TABLES);
    }
  }

  /** The version the step committed, false when it had nothing to do. */
  private async applied(
    step: CommitStep,
    guard: () => number,
    origin?: CommitLayout,
  ): Promise<boolean | number> {
    const { table: name, kind, payload } = step;
    const db = await this.connection();
    // An interrupted write can have made the table already.
    if (kind === "create" && (await db.tableNames()).includes(name))
      try {
        (await db.openTable(name)).close();
        return false;
      } catch (error) {
        if (!(await this.halfMade(error, name))) throw error;
      }
    if (name === FORMAT_TABLE) return applyFormat(db, step, guard);
    // Another collection can take over this tenant while the original batch is pending.
    const layout = origin ? tableLayout(origin) : this.layout;
    if (kind === "create" && payload === null) {
      guard();
      (await db.createEmptyTable(name, this.schemas(name, layout))).close();
      return true;
    }
    const t = await db.openTable(name);
    try {
      const persisted = await t.schema();
      if (kind === "merge" && Array.isArray(payload) && payload.length) {
        const { fields } = this.schemas(name, layout);
        const actual = new Map(persisted.fields.map((field) => [field.name, String(field.type)]));
        // The rows can have columns of fields that are no longer declared.
        if (
          (name !== layout.rowsName && persisted.fields.length !== fields.length) ||
          fields.some((f) => actual.get(f.name) !== String(f.type))
        )
          throw new Error("Incompatible Lance table layout");
        const data = this.m.lancedb.makeArrowTable(payload as Record<string, unknown>[], {
          schema: persisted,
        });
        await merge(t, this.mergeColumns(name, layout), step.replaces).execute(data, {
          timeoutMs: guard(),
        });
      } else if (kind === "fields") {
        guard();
        if (!(await this.addFields(t, layout))) return false;
      } else if (kind === "delete" && typeof payload === "string") {
        guard();
        // Lance commits a version even when no rows match.
        await t.delete(payload);
      } else if (kind === "upkeep") {
        const { prune, ...step } = (payload ?? {}) as { prune?: number };
        if (prune !== undefined) {
          guard();
          await pruneTable(t, prune);
        } else if (Object.keys(step).length) {
          await this.rework(t, step as Rework, guard);
          if ("index" in step && name === this.layout.rowsName) this.prewarmSoon();
        } else if (await this.maintain(t, name, guard, layout))
          if (name === this.layout.rowsName) this.prewarmSoon();
      } else throw new Error("Invalid Lance commit operation");
      return await t.version();
    } finally {
      t.close();
    }
  }

  private vectorIndex(): Lance.Index {
    return this.m.lancedb.Index.ivfFlat({ distanceType: "cosine" });
  }

  /** The vector columns of the rows that are due an index: a first one, or one built again. */
  private async vectorsDue(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const least = this.remote ? BUCKET_VECTOR_INDEX_ROWS : VECTOR_INDEX_ROWS;
    if ((await this.countParts(t)) < least) return [];
    const indices = await t.listIndices();
    const due: string[] = [];
    for (const { column } of layout.spaces) {
      const index = indices.find((i) => i.columns.includes(column));
      const stats = index && (await t.indexStats(index.name));
      if (
        stats
          ? (stats.numIndices ?? 1) > INDEX_PARTS || (!this.remote && behind(stats))
          : // `IS NOT NULL` on the column itself takes seconds once some rows have no vector.
            (await t.countRows(`array_element(${column}, 1) IS NOT NULL`)) >= least
      )
        due.push(column);
    }
    return due;
  }

  /**
   * Makes the indexes a table lacks, and brings the others up to date and merges its small files
   * once enough of either has gathered. In a bucket it never deletes a version: a write that was
   * interrupted goes back to the one before it. Answers whether it changed an index or a file.
   */
  private async maintain(
    t: Lance.Table,
    name: string,
    guard: () => void,
    layout = this.layout,
  ): Promise<boolean> {
    const count = await t.countRows();
    if (!count) return false;
    let made = false;
    const { Index } = this.m.lancedb;
    const make: Lance.Table["createIndex"] = (...args) => {
      guard();
      made = true;
      return t.createIndex(...args);
    };
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    if (name === layout.rowsName && !have.has("_searchText"))
      await make("_searchText", { config: Index.fts(FULL_TEXT) });
    if (count >= SCALAR_INDEX_ROWS)
      for (const column of this.scalarColumns(name, layout))
        if (!have.has(column)) await make(column, { config: this.indexOf(column) });
    if (name === layout.rowsName)
      for (const column of await this.vectorsDue(t, layout))
        await make(column, { config: this.vectorIndex(), replace: true });
    const files = async () => (await t.stats()).fragmentStats.numFragments;
    // Merged files count as small too, so what counts is how many came since the last merge.
    const merged = this.mergedFiles.get(name) ?? Math.ceil(count / FRAGMENT_ROWS);
    let due = (await files()) > merged + (this.remote ? bucketSmallFiles(count) : SMALL_FILES);
    for (const { name: index } of due ? [] : await t.listIndices()) {
      const stats = await t.indexStats(index);
      due ||=
        stats !== undefined &&
        (this.remote ? behind(stats, BUCKET_WAITING_ROWS, BUCKET_WAITING_SHARE) : behind(stats));
    }
    if (!due) return made;
    guard();
    await compact(t, false, this.remote ? 0 : undefined);
    this.mergedFiles.set(name, await files());
    return true;
  }

  /** How many files each table had after its last merge, as far as this process knows. */
  private readonly mergedFiles = new Map<string, number>();

  private mergeColumns(name: string, layout = this.layout): string | string[] {
    if (name === layout.rowsName) return "key";
    if (name === layout.sourcesName) return ["tree", "path"];
    if (name === layout.builtName) return "tree";
    if (name === EMBEDDER_TABLE) return "position";
    if (name === "ingest") return "sequence";
    if (name === REMOVALS_TABLE) return "id";
    return ["sha256", "view", "embedder"];
  }

  private async mergeInto(
    name: string,
    records: Record<string, unknown>[],
    replaces?: string,
  ): Promise<void> {
    if (records.length === 0) return;
    if (this.remote)
      return this.remote.batch(async (steps) => {
        const t = await this.table(name, "read");
        if (!t && !steps.some((s) => s.table === name && s.kind === "create"))
          steps.push({ table: name, kind: "create", payload: null });
        if (
          t &&
          name === this.layout.rowsName &&
          !steps.some((s) => s.kind === "fields") &&
          (await this.stagingRead(() => this.missing(t))).length
        )
          steps.push({ table: name, kind: "fields", payload: null });
        steps.push({
          table: name,
          kind: "merge",
          payload: records as CommitStep["payload"],
          ...(replaces !== undefined && { replaces }),
        });
      });
    const on = this.mergeColumns(name);
    const t = (await this.table(name, "write")) as Lance.Table;
    const rows = name === this.layout.rowsName;
    if (rows) await this.addFields(t);
    const schema = rows ? await t.schema() : this.schemas(name);
    const data = await arrowTable(this.m.lancedb, records, schema);
    await merge(t, on, replaces).execute(data);
    if (name === "ingest") {
      await this.maintain(t, name, () => {});
      return;
    }
    // Train on the first write. A cache write can outlive an interrupted indexing batch.
    const columns = this.scalarColumns(name);
    if (columns.length === 0) return;
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    for (const column of columns) {
      if (!have.has(column)) await t.createIndex(column, { config: this.indexOf(column) });
    }
    // A folder's upkeep does this beside the saves.
    if (have.size > 0 && (name === "jobs" || name === "vectors") && !this.layout.documents)
      await compact(t, true);
  }

  private async deleteFrom(name: string, where: string): Promise<void> {
    if (this.remote)
      return this.remote.batch(async (steps) => {
        if (
          steps.some((s) => s.table === name && s.kind === "create") ||
          (await this.stagingRead(() => this.table(name, "read")))
        )
          steps.push({ table: name, kind: "delete", payload: where });
      });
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
    if (this.layout.documents)
      return this.change(async (changes) => {
        const written = new Set(rows.filter((row) => row.tree === tree).map((row) => row.path));
        await this.goodbye(
          where,
          paths.every((path) => written.has(path)),
        );
        changes.remove({ tree, paths });
        await this.putRows(rows);
      });
    await this.goodbye(where);
    await this.putRows(rows, where);
  }

  private async putRows(rows: Row[], replaces?: string): Promise<void> {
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
        o[s.column] = v ? this.vector(v) : null;
      }
      return o;
    });
    if (this.layout.documents)
      return this.change(async (changes) => {
        for (const record of records) record._row = "part";
        changes.put(records);
        await this.kept(rows);
      });
    await this.mergeInto(this.layout.rowsName, records, replaces);
    await this.kept(rows);
  }

  async remove(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (this.layout.documents)
      return this.change(async (changes) => {
        await this.goodbye(`key IN (${sqlList(keys)})`);
        changes.remove({ keys });
      });
    await this.goodbye(`key IN (${sqlList(keys)})`);
    await this.deleteFrom(this.layout.rowsName, `key IN (${sqlList(keys)})`);
  }

  async removePaths(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    const where = pathsWhere(tree, paths);
    if (this.layout.documents)
      return this.change(async (changes) => {
        await this.goodbye(where);
        changes.remove({ tree, paths });
      });
    await this.goodbye(where);
    await this.deleteFrom(this.layout.rowsName, where);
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

  async sidecars(tree: string): Promise<Map<string, SidecarFields>> {
    const byId = new Map<string, SidecarFields>();
    const table = await this.table(this.layout.rowsName, "read");
    if (!table) return byId;
    const rows = await table
      .query()
      .select(["id", "metadata"])
      .where(`tree = ${sqlString(tree)} AND metadata IS NOT NULL`)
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

  /** Declared fields the rows are known to have a column for, so that a search need not ask. */
  private readonly stored = new Set<string>();

  /** The declared fields the rows have no column for yet: no document has set them. */
  private async missing(t: Lance.Table, layout = this.layout): Promise<string[]> {
    const declared = Object.keys(layout.fields);
    if (declared.every((name) => this.stored.has(name))) return [];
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
      if (layout === this.layout) this.stored.add(name);
      return false;
    });
  }

  /** Adds the columns of declared fields the rows lack. Returns whether there were any. */
  private async addFields(t: Lance.Table, layout = this.layout): Promise<boolean> {
    // Recovery can have put the table back to before an interrupted change.
    this.stored.clear();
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

  /** What filters keep in the rows table as it is now, so one that is used again is counted once. */
  private counted?: { version: number; rows: Map<string, Promise<number>> };

  /**
   * How much of a vector index a search reads: all of it under a filter, or kinds, that keep few of
   * the rows or fewer than the search asks for, which compares every vector they keep.
   */
  private async searchEffort(t: Lance.Table, where: string, limit: number): Promise<number> {
    if (!where) return SEARCH_EFFORT;
    const version = await t.version();
    if (this.counted?.version !== version || this.counted.rows.size >= COUNTED_FILTERS)
      this.counted = { version, rows: new Map() };
    const { rows } = this.counted;
    const count = (filter?: string) => {
      const found = rows.get(filter ?? "") ?? this.countParts(t, filter);
      rows.set(filter ?? "", found);
      // A count that failed is made again.
      found.catch(() => rows.delete(filter ?? ""));
      return found;
    };
    const all = await count();
    // A table too small for a vector index is not counted.
    if (all < (this.remote ? BUCKET_VECTOR_INDEX_ROWS : VECTOR_INDEX_ROWS)) return 1;
    const kept = await count(where);
    return kept < limit || kept < all * BROAD_FILTER ? 1 : SEARCH_EFFORT;
  }

  async query(q: StoreQuery): Promise<Hit[]> {
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return [];
    const missing = await this.missing(t);
    const columns = q.names
      ? [...NAME_COLUMNS, ...(q.fields ?? []).filter((name) => !missing.includes(name))]
      : this.columns(missing, q);
    const where = [
      q.kinds ? (q.kinds.length > 0 ? `viewKind IN (${sqlList(q.kinds)})` : "1 = 0") : undefined,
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
      // More groups are read when the nearest ones do not fill the limit.
      else vq = vq.searchEffort(await this.searchEffort(t, where, q.limit)).maximumNprobes(0);
      if (where) vq = vq.where(where);
      const found = (await vq.toArray()) as Record<string, unknown>[];
      hits = found.map((o) => ({ row: this.toRow(o), score: 1 - (o._distance as number) }));
    } else if (q.text !== undefined) {
      const search = fullText(q.text, this.m.lancedb);
      if (search === undefined) return [];
      checkDeadline();
      let fq = t
        .query()
        .fullTextSearch(search)
        .select([...columns, "_score"])
        .limit(q.limit);
      if (where) fq = fq.where(where);
      const found = (await fq.toArray()) as Record<string, unknown>[];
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

  /** Every documents table of the folder, whatever embedders it is of. */
  private async documentTables(): Promise<string[]> {
    return (await readdir(this.dir).catch(() => []))
      .filter((name) => name.startsWith(DOCUMENTS) && name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
  }

  /** A folder's record is the one written last, in any of its documents tables. */
  private async recordedEmbedders(): Promise<EmbedderRecord[]> {
    let newest: ReturnType<typeof toEmbedders> | undefined;
    for (const name of await this.documentTables()) {
      const t = await this.table(name, "read");
      if (!t) continue;
      checkDeadline();
      const [row] = await t
        .query()
        .where(`key = ${sqlString(EMBEDDERS_KEY)}`)
        .select(["_record"])
        .toArray();
      const held = row && toEmbedders(row);
      if (held && (!newest || held.at > newest.at)) newest = held;
    }
    return newest?.records ?? [];
  }

  async embedders(): Promise<EmbedderRecord[]> {
    if (this.layout.documents) return this.recordedEmbedders();
    const found = await this.select(EMBEDDER_TABLE, "id IS NOT NULL");
    return found
      .sort((a, b) => (a.position as number) - (b.position as number))
      .map((o) => ({
        id: o.id as string,
        revision: o.revision as string,
        dimension: o.dimension as number,
        ...(typeof o.localEndpoint === "string"
          ? { localEndpoint: JSON.parse(o.localEndpoint) }
          : {}),
        ...(typeof o.retention === "string" ? { retention: o.retention as Retention } : {}),
      }));
  }

  async recordEmbedders(records: EmbedderRecord[]): Promise<void> {
    if (this.layout.documents)
      return this.change((changes) => changes.put([embeddersRecord(records, Date.now())]));
    const rows = records.map((r, position) => ({
      position,
      ...r,
      retention: r.retention ?? null,
      localEndpoint: r.localEndpoint ? JSON.stringify(r.localEndpoint) : null,
    }));
    return this.batch(async () => {
      await this.deleteFrom(EMBEDDER_TABLE, "id IS NOT NULL");
      await this.mergeInto(EMBEDDER_TABLE, rows);
    });
  }

  /** Whether this collection has documents, and only in tables made for other embedders. */
  async heldByAnotherLayout(tree: string): Promise<boolean> {
    if (!(await this.guard("read"))) return false;
    checkDeadline();
    const { documents } = this.layout;
    const names = documents
      ? await this.documentTables()
      : (await (await this.connection()).tableNames()).filter((n) => n.startsWith("sources_"));
    const where = `${documents ? "_row = 'document' AND " : ""}tree = ${sqlString(tree)}`;
    const holds = async (name: string) => {
      checkDeadline();
      const table = await this.table(name, "read");
      return ((await table?.countRows(where)) ?? 0) > 0;
    };
    const own = documents ? this.layout.rowsName : this.layout.sourcesName;
    if (names.includes(own) && (await holds(own))) {
      this.settled.add(tree);
      return false;
    }
    for (const name of names) if (name !== own && (await holds(name))) return true;
    return false;
  }

  async collections(): Promise<CollectionRecord[]> {
    await this.format();
    if (
      !this.remote &&
      !(await stat(this.dir).then(
        () => true,
        () => false,
      ))
    )
      return [];
    checkDeadline();
    const names = new Set(await (await this.connection()).tableNames());
    checkDeadline();
    // A store keeps one sources/built pair per table layout (its embedders). A store
    // opened with a layout (an index's) counts only its own; one opened without (a listing
    // from a store spec) takes, per collection, the layout whose ledgers were written last.
    const { documents } = this.layout;
    const rows = documents ? DOCUMENTS : "rows_";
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
        const name = documents ? `${rows}${layout}` : `${kind}_${layout}`;
        const t = names.has(name) ? await this.table(name, "read") : undefined;
        if (!t) continue;
        checkDeadline();
        for (const v of await t.listVersions()) {
          checkDeadline();
          at = Math.max(at, new Date(v.timestamp).getTime());
        }
        checkDeadline();
        const all = t
          .query()
          .select(
            kind === "sources"
              ? ["tree"]
              : documents
                ? ["tree", "_record"]
                : ["tree", "head", "at"],
          );
        const held = (await (documents
          ? all.where(`_row = '${kind === "built" ? "built" : "document"}'`)
          : all
        ).toArray()) as Record<string, unknown>[];
        for (const o of held) {
          checkDeadline();
          const e = entry(o.tree as string);
          if (kind === "sources") e.documents += 1;
          else
            e.builtFrom = documents ? toBuilt(o) : { head: o.head as string, at: o.at as string };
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
    if (this.layout.documents)
      return this.change((changes) => changes.remove({ keys: [builtKey(tree)] }));
    await this.deleteFrom(this.layout.builtName, `tree = ${sqlString(tree)}`);
  }

  async recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void> {
    if (this.layout.documents)
      return this.change((changes) => changes.put([builtRecord(tree, built)]));
    await this.mergeInto(this.layout.builtName, [{ tree, head: built.head, at: built.at }]);
  }

  async builtFrom(tree: string): Promise<BuiltFrom | undefined> {
    if (this.layout.documents) {
      const t = await this.table(this.layout.rowsName, "read");
      checkDeadline();
      const [held] = t
        ? await t
            .query()
            .where(`key = ${sqlString(builtKey(tree))}`)
            .select(["_record"])
            .toArray()
        : [];
      return held ? toBuilt(held) : undefined;
    }
    const [o] = await this.select(this.layout.builtName, `tree = ${sqlString(tree)}`);
    return o ? { head: o.head as string, at: o.at as string } : undefined;
  }

  async sources(tree: string): Promise<SourceRow[]> {
    return this.readSources(`tree = ${sqlString(tree)}`);
  }

  /**
   * The last answers of `hasOthers`, each true of one version of the sources table. Kept for a bucket
   * alone: its tables are never made anew, as a local rebuild's are, whose versions start again.
   */
  private readonly others = new Map<string, { version: number; answer: boolean }>();

  async hasOthers(tree: string, origin: string, heardBy?: string): Promise<boolean> {
    const { documents } = this.layout;
    const rows = await this.table(this.layout.rowsName, "read");
    if (!rows) return false;
    const t = documents ? rows : await this.table(this.layout.sourcesName, "read");
    if (!t) return false;
    // Only a document's row has an origin.
    const [from, meta] = documents ? ["_origin", "_meta"] : ["origin", "meta"];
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
    // Read before the rows: a write between the two is then asked about again.
    const version = this.remote && (await t.version());
    checkDeadline();
    const known = this.others.get(where);
    if (known && known.version === version) return known.answer;
    const answer = (await t.query().where(where).select([from]).limit(1).toArray()).length > 0;
    if (version !== undefined) this.others.set(where, { version, answer });
    return answer;
  }

  async sourcesByPaths(tree: string, paths: string[]): Promise<SourceRow[]> {
    if (!paths.length) return [];
    if (this.layout.documents)
      return this.readSources(
        `key IN (${sqlList(paths.map((path) => documentKey(tree, path)))})`,
        true,
      );
    return this.readSources(`tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`);
  }

  async *sourcePaths(tree: string, origin: string): AsyncIterable<string[]> {
    if (!(await this.stagingRead(() => this.table(this.layout.rowsName, "read")))) return;
    if (this.layout.documents)
      yield* this.paths(
        this.layout.rowsName,
        `tree = ${sqlString(tree)} AND _origin = ${sqlString(origin)}`,
      );
    else
      yield* this.paths(
        this.layout.sourcesName,
        `tree = ${sqlString(tree)} AND origin = ${sqlString(origin)}`,
      );
  }

  private stagingRead<T>(read: () => Promise<T>) {
    return this.remote ? this.remote.stagingRead(read) : read();
  }

  private async *paths(name: string, where: string): AsyncIterable<string[]> {
    const pages = this.pathPages(name, where);
    try {
      while (true) {
        const page = await this.stagingRead(() => pages.next());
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

  /** With `named`, the filter names documents' rows by key, and nothing else is asked of them. */
  private async readSources(where: string, named = false): Promise<SourceRow[]> {
    // Without a rows table its sources describe nothing that exists.
    const rows = await this.table(this.layout.rowsName, "read");
    if (!rows) return [];
    if (this.layout.documents) {
      checkDeadline();
      const held = rows
        .query()
        .where(named ? where : `_row = 'document' AND ${where}`)
        .select(SOURCE_COLUMNS);
      return (await held.toArray()).map(toSource);
    }
    return (await this.select(this.layout.sourcesName, where)).map((o) => ({
      tree: o.tree as string,
      path: o.path as string,
      origin: o.origin as string,
      version: o.version as string,
      sha256: o.sha256 as string,
      meta: o.meta as string,
    }));
  }

  async putSources(rows: SourceRow[]): Promise<void> {
    if (this.layout.documents)
      return this.change((changes) => changes.put(rows.map(documentRecord)));
    await this.mergeInto(this.layout.sourcesName, rows as unknown as Record<string, unknown>[]);
  }

  async removeSources(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    if (this.layout.documents)
      return this.change((changes) =>
        changes.remove({ keys: paths.map((path) => documentKey(tree, path)) }),
      );
    await this.deleteFrom(
      this.layout.sourcesName,
      `tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`,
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

  /** A vector as a record holds it: a journal writes plain numbers. */
  private vector(v: Float32Array) {
    return this.remote ? Array.from(v) : v;
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.mergeInto(
      "vectors",
      vectors.map((v) => ({ sha256: v.sha256, view: v.view, embedder, vec: this.vector(v.vec) })),
    );
  }

  /** Ledger rows of a job, of these sequences, or of one collection in any of the states. */
  async ingestRows(
    filter?: string | number[] | { collection?: string; states: string[]; ids?: string[] },
  ) {
    if (Array.isArray(filter) && !filter.length) return [];
    const where =
      typeof filter === "string"
        ? `job = ${sqlString(filter)}`
        : Array.isArray(filter)
          ? `sequence IN (${filter.join(", ")})`
          : filter
            ? `${filter.collection === undefined ? "" : `collection = ${sqlString(filter.collection)} AND `}state IN (${sqlList(filter.states)})${
                filter.ids ? ` AND id IN (${sqlList(filter.ids)})` : ""
              }`
            : "true";
    return this.stagingRead(() => this.select("ingest", where));
  }

  async ingestHead(job: string): Promise<Record<string, unknown> | undefined> {
    return this.stagingRead(async () => {
      const t = await this.table("ingest", "read");
      const [row] = t
        ? await t
            .query()
            .where(`job = ${sqlString(job)}`)
            .orderBy({ columnName: "sequence", ascending: true })
            .limit(1)
            .toArray()
        : [];
      return row;
    });
  }

  /** Where every item of a job stands, in order. */
  async ingestStates(job: string): Promise<IngestState[]> {
    const rows = await this.stagingRead(async () => {
      const t = await this.table("ingest", "read");
      if (!t) return [];
      return t
        .query()
        .where(`job = ${sqlString(job)}`)
        .select([
          "sequence",
          "id",
          "operation",
          "state",
          "attempts",
          "retryAt",
          "format",
          "embedder",
        ])
        .toArray();
    });
    return (rows as IngestState[]).sort((a, b) => a.sequence - b.sequence);
  }

  async openIngestJobs(): Promise<string[]> {
    const rows = await this.stagingRead(async () => {
      const t = await this.table("ingest", "read");
      return t ? t.query().where("open = 1").select(["job", "sequence"]).toArray() : [];
    });
    rows.sort((a, b) => a.sequence - b.sequence);
    return [...new Set(rows.map((row) => row.job as string))];
  }

  async forgetIngest(cutoff: number, before: number): Promise<void> {
    const where = `createdAt < ${cutoff} AND open = 0 AND sequence < ${before}`;
    const t = await this.stagingRead(() => this.table("ingest", "read"));
    if (t && (await t.countRows(where))) await this.deleteFrom("ingest", where);
  }

  /** The queue as a whole, without reading the items that have settled. */
  async ingestBacklog() {
    const states: Record<string, number> = {};
    let oldest: number | undefined;
    let stagedBytes = 0;
    const table = await this.table("ingest", "read");
    if (table) {
      for (const state of ["committed", "failed", "superseded", "cancelled"]) {
        const count = await table.countRows(`state = '${state}'`);
        if (count) states[state] = count;
      }
      const rows = table
        .query()
        .where(`state IN (${sqlList([...ACTIVE])})`)
        .select(["state", "createdAt", "stagedBytes"]);
      for await (const batch of rows) {
        for (const row of batch) {
          states[row.state] = (states[row.state] ?? 0) + 1;
          stagedBytes += row.stagedBytes;
          oldest = Math.min(oldest ?? row.createdAt, row.createdAt);
        }
      }
    }
    return { states, oldest, stagedBytes };
  }

  /** Who holds the bucket's writer lease, and whether that is this store. */
  async lease() {
    if (!this.remote) return;
    const held = await readLease(this.dir, this.storageOptions ?? {});
    return held && { ...held, own: held.holder === this.remote.holder };
  }

  async lastIngestSequence(): Promise<number> {
    return this.stagingRead(async () => {
      const table = await this.table("ingest", "read");
      if (!table) return 0;
      const [last] = await table
        .query()
        .select(["sequence"])
        .orderBy({ columnName: "sequence", ascending: false })
        .limit(1)
        .toArray();
      return last?.sequence ?? 0;
    });
  }

  /**
   * What became of the later items for the same documents. One that was committed, or replaced by a
   * still later write, has replaced the item. While one is open and none has, the item waits. One
   * that failed or was cancelled counts for nothing.
   */
  async laterIngest(items: { collection: string; id: string; sequence: number }[]) {
    return this.stagingRead(async () => {
      const later = new Map<number, "replaced" | "waits">();
      if (!items.length) return later;
      const table = await this.table("ingest", "read");
      if (!table) return later;
      const where = items
        .map(
          ({ collection, id, sequence }) =>
            `(collection = ${sqlString(collection)} AND id = ${sqlString(id)} AND sequence > ${sequence} AND state NOT IN ('failed', 'cancelled'))`,
        )
        .join(" OR ");
      for await (const batch of table
        .query()
        .where(where)
        .select(["collection", "id", "sequence", "state"])) {
        for (const row of batch) {
          const settled = row.state === "committed" || row.state === "superseded";
          for (const item of items) {
            if (
              item.collection === row.collection &&
              item.id === row.id &&
              item.sequence < row.sequence
            )
              if (settled || !later.has(item.sequence))
                later.set(item.sequence, settled ? "replaced" : "waits");
          }
        }
      }
      return later;
    });
  }

  async putIngest(records: Record<string, unknown>[]) {
    // The queue says what the index holds, so the index is written first.
    await this.commit();
    await this.mergeInto("ingest", records);
  }

  async jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]> {
    if (keys.length === 0) return [];
    if (this.layout.documents) return (await this.ledger())?.vendorJobs(embedder, keys) ?? [];
    const wanted = new Set(keys.map((k) => `${k.sha256}\0${k.view}`));
    const shas = [...new Set(keys.map((k) => k.sha256))];
    const found = await this.select(
      "jobs",
      `embedder = ${sqlString(embedder)} AND sha256 IN (${sqlList(shas)})`,
    );
    return found
      .filter((o) => wanted.has(`${o.sha256 as string}\0${o.view as string}`))
      .map((o) => ({
        sha256: o.sha256 as string,
        view: o.view as string,
        job: o.job as string,
        ...(o.segments !== null &&
          o.segments !== undefined && { segments: JSON.parse(o.segments as string) }),
      }));
  }

  async recordJobs(embedder: string, jobs: JobRecord[]): Promise<void> {
    if (jobs.length === 0) return;
    if (this.layout.documents) return (await this.ledger(true)).recordVendorJobs(embedder, jobs);
    await this.mergeInto(
      "jobs",
      jobs.map((j) => ({
        sha256: j.sha256,
        view: j.view,
        embedder,
        job: j.job,
        segments: j.segments ? JSON.stringify(j.segments) : null,
      })),
    );
  }

  async removeJobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<void> {
    if (keys.length === 0) return;
    if (this.layout.documents) return (await this.ledger())?.removeVendorJobs(embedder, keys);
    const pairs = keys.map(
      (k) => `(sha256 = ${sqlString(k.sha256)} AND view = ${sqlString(k.view)})`,
    );
    await this.deleteFrom("jobs", `embedder = ${sqlString(embedder)} AND (${pairs.join(" OR ")})`);
  }

  /** The tables of a bucket whose upkeep a write has made due, the longest waiting first. */
  private readonly untended = new Set<string>();

  /** Makes the upkeep of a bucket's tables due, for `upkeep` to do. The rows come last: only searches read them. */
  tendSoon(): void {
    const { rowsName, sourcesName, builtName } = this.layout;
    for (const table of ["ingest", sourcesName, "vectors", "jobs", builtName, rowsName])
      this.untended.add(table);
  }

  /** Does the upkeep that is due, one table at a time. Stops when `pause` says so, and answers whether some is left. */
  async upkeep(pause: () => boolean): Promise<boolean> {
    if (!this.untended.size) return false;
    const names = await this.tableNames();
    for (const table of this.untended) {
      this.untended.delete(table);
      if (names.includes(table))
        await this.remote!.batch(async (steps) => {
          steps.push({ table, kind: "upkeep", payload: null });
        });
      if (pause()) break;
    }
    return this.untended.size > 0;
  }

  /**
   * Refresh indexes after a batch. Filesystem writers also compact each table.
   */
  async optimize(): Promise<void> {
    if (this.remote)
      return this.remote.batch(async (steps) => {
        const names = await (await this.connection()).tableNames();
        for (const table of [
          this.layout.rowsName,
          this.layout.sourcesName,
          "vectors",
          "jobs",
          "ingest",
          this.layout.builtName,
        ]) {
          if (steps.some((s) => s.table === table && s.kind === "upkeep")) continue;
          if (names.includes(table) || steps.some((s) => s.table === table && s.kind === "create"))
            steps.push({ table, kind: "upkeep", payload: null });
        }
      });
    if (this.layout.documents) return this.tendNow();
    await this.guard("modify");
    const rows = await this.table(this.layout.rowsName, "read");
    if (rows && (await rows.countRows()) > 0) {
      const have = new Set((await rows.listIndices()).flatMap((i) => i.columns));
      const { Index } = this.m.lancedb;
      if (!have.has("_searchText"))
        await rows.createIndex("_searchText", { config: Index.fts(FULL_TEXT) });
      for (const column of await this.vectorsDue(rows))
        await rows.createIndex(column, { config: this.vectorIndex(), replace: true });
    }
    const { rowsName, sourcesName, builtName } = this.layout;
    for (const name of [rowsName, sourcesName, builtName, "vectors", "jobs", "ingest"]) {
      const t = await this.table(name, "read");
      if (t) await compact(t);
    }
  }

  /** The upkeep in progress. */
  tending?: Promise<void>;
  private tendAgain = false;
  private tendTimer?: NodeJS.Timeout;
  /** The last upkeep lost a commit to a save. The next one runs alone. */
  private lostUpkeep = false;
  private closed = false;

  /**
   * Starts a folder's upkeep beside its saves and searches when some is due. Nothing waits for it:
   * a program that stops leaves files no version names, which a later upkeep deletes.
   */
  upkeepSoon(): void {
    if (this.closed || !this.layout.documents) return;
    this.tendAgain = true;
    this.tending ??= (async () => {
      try {
        while (this.tendAgain && !this.closed) {
          this.tendAgain = false;
          await this.tend();
        }
      } catch {
        // What is left to do is still due at the next look.
      } finally {
        this.tending = undefined;
      }
    })();
  }

  /** After a write to a folder: what it gathered is committed, and the upkeep starts if due. */
  async tendWhenDue(): Promise<void> {
    if (!this.layout.documents) return this.optimize();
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

  /** The upkeep's wait for the step lock, which a drop of tables ends. */
  private yielding?: AbortController;

  /**
   * Runs what closes and deletes tables with no upkeep at them: this store's has ended, and the
   * upkeep lock keeps another program's out.
   */
  private async quiet<T>(work: () => Promise<T>): Promise<T> {
    this.yielding?.abort();
    await this.idle();
    const turn = await lock(this.dir, "upkeep", { timeoutMs: this.lockTimeoutMs });
    try {
      return await work();
    } finally {
      turn.release();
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
    return stats && stats.numUnindexedRows > UNINDEXED_ROWS ? t : undefined;
  }

  /**
   * One call of a folder's upkeep, when rows outside the text index are about to slow searches or
   * a removal is to be erased. It holds the upkeep lock, so one call runs per folder, and not the
   * step lock, so saves go on. LanceDB lets a save win a conflict; the call that lost runs again
   * under the step lock.
   */
  private async tend(now = false): Promise<void> {
    if (!(await this.ledger())) return;
    const behind = now ? await this.table(this.layout.rowsName, "read") : await this.behindIndex();
    const erasing = await this.eraseDue();
    if (!behind && !erasing) return;
    // `lock` and not `tryLock`: beside steady saves a try never finds the lock free. It gives up
    // when this store holds the step lock itself, or comes to need the tables to itself. The step
    // lock is always the first of the two: a drop of tables holds it and waits for the upkeep's.
    let alone: { release(): Promise<void> } | undefined;
    if (this.lostUpkeep) {
      this.yielding = new AbortController();
      try {
        if (this.slot) this.yielding.abort();
        // The lock alone: finishing a reset is a step's work, and it waits for the upkeep.
        const { signal } = this.yielding;
        alone = this.took(await lock(this.dir, "step", { timeoutMs: this.lockTimeoutMs, signal }));
      } catch {
        return;
      } finally {
        this.yielding = undefined;
      }
    }
    this.turn = tryLock(this.dir, "upkeep");
    // Another program's call does it.
    if (!this.turn) return alone?.release();
    try {
      if (behind) {
        const cutoff = await this.keptFrom(Date.now() - KEEP_VERSIONS_MS);
        for (const column of await this.vectorsDue(behind))
          await behind.createIndex(column, { config: this.vectorIndex(), replace: true });
        await compact(behind, false, cutoff);
        const cache = await this.table("vectors", "read");
        if (cache) await compact(cache, !now, cutoff);
        this.usage = undefined;
        // The copy takes the merged files now, so that the files they replace can go.
        if (this.copy?.savedInCopy) this.copy.soon();
      }
      if (erasing) await this.erase();
      this.lostUpkeep = false;
    } catch (error) {
      if (!isConflict(error)) throw error;
      this.lostUpkeep = true;
      this.tendAgain = true;
    } finally {
      this.letGo();
      await alone?.release();
    }
  }

  /** What removing documents still has to do, the oldest first. */
  async removals(): Promise<Removal[]> {
    if (this.layout.documents)
      return ((await this.ledger())?.erasures<Removal>() ?? []).sort((a, b) => a.at - b.at);
    const rows = await this.stagingRead(() => this.select(REMOVALS_TABLE, "true"));
    return rows
      .map((o) => ({
        id: o.id as string,
        at: o.at as number,
        rewrittenAt: o.rewrittenAt as number,
        ...(JSON.parse(o.details as string) as Pick<
          Removal,
          "vectors" | "media" | "unused" | "unusedIn" | "rebuilding"
        >),
      }))
      .sort((a, b) => a.at - b.at);
  }

  private async recordRemoval(removal: Removal): Promise<void> {
    const record = removalRecord(removal);
    const { id } = removal;
    if (!this.remote) {
      const open = this.pending;
      if (open) open.removals.set(id, removal);
      else if (this.layout.documents) (await this.ledger(true)).erasure(id, removal);
      else await this.mergeInto(REMOVALS_TABLE, [record]);
      return;
    }
    await this.remote.batch(async (steps) => {
      const held = steps.find(
        (s) =>
          s.table === REMOVALS_TABLE &&
          s.kind === "merge" &&
          (s.payload as { id: string }[])[0]!.id === id,
      );
      if (held) held.payload = [record];
      else await this.mergeInto(REMOVALS_TABLE, [record]);
    });
  }

  private async unrecordRemovals(removals: Removal[]): Promise<void> {
    const ids = removals.map((r) => r.id);
    if (this.layout.documents) {
      const ledger = await this.ledger(true);
      // The record names the removed documents. The names go first, and the record only once
      // nothing of them is left beside the ledger's file: until then the erasure is not done.
      ledger.write(() => {
        for (const { ids: _, ...removal } of removals) ledger.erasure(removal.id, removal);
      });
      if (!ledger.checkpoint()) return this.tendLater();
      ledger.write(() => {
        for (const id of ids) ledger.erasure(id);
        // The change that drops the record names them too, so a copy gets a new base instead.
        ledger.rebase();
      });
      return;
    }
    if (ids.length) await this.deleteFrom(REMOVALS_TABLE, `id IN (${sqlList(ids)})`);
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
  private async goodbye(where: string, replaced = false): Promise<void> {
    const vectors = new Set<string>();
    const media = new Set<string>();
    let found = false;
    const ids: Record<string, Set<string>> = {};
    await this.stagingRead(async () => {
      const t = await this.table(this.layout.rowsName, "read");
      if (!t) return;
      const columns = this.layout.spaces.map((s) => s.column);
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
    });
    if (!found) return;
    const removal = this.startRemoval();
    if (!replaced) delete removal.replaced;
    removal.vectors = [...new Set([...removal.vectors, ...vectors])];
    removal.media = [...new Set([...removal.media, ...media])];
    if (this.layout.documents)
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
  private async kept(rows: Row[]): Promise<void> {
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
    const status = removalStatus(await this.removals());
    if (!status.complete || !this.layout.documents) return status;
    // A copy in a bucket still holds them until its new base has landed and its old files are deleted.
    const ledger = await this.ledger();
    const behind = ledger?.copied() && (ledger.marks().base || ledger.deletes().length);
    return behind ? { complete: false } : status;
  }

  /**
   * Whether a removal has waited long enough for its next step. The earlier version of a document
   * that was saved again waits longer for its first, the rewrite, unless it goes with another's.
   */
  private readonly ripe = ({ at, rewrittenAt, replaced }: Removal) =>
    Math.max(at, rewrittenAt) <
    Date.now() - (replaced && !rewrittenAt ? REPLACED_KEEP_MS : KEEP_VERSIONS_MS);

  /** The removals that wait for no rebuild. */
  private async notRebuilding(held: Removal[]): Promise<Removal[]> {
    const ready: Removal[] = [];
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

  async eraseDue(): Promise<boolean> {
    await this.commit();
    return (
      this.pruning !== undefined ||
      this.pruneDue() ||
      (await this.notRebuilding(await this.removals())).some(this.ripe)
    );
  }

  /**
   * First every file that held a removed document is written again without it, for several removals
   * together. The replaced files go once no search can be reading them.
   */
  async erase(options: EraseOptions = {}): Promise<RemovalStatus> {
    if (!this.layout.documents || this.turn) return this.eraseNow(options);
    // One upkeep call runs per folder. A caller that holds the step lock never waits for it.
    this.turn = this.slot
      ? tryLock(this.dir, "upkeep")
      : await lock(this.dir, "upkeep", { timeoutMs: this.lockTimeoutMs });
    if (!this.turn) return this.removal();
    try {
      return await this.eraseNow(options);
    } catch (error) {
      if (!isConflict(error) || this.slot) throw error;
    } finally {
      this.letGo();
    }
    // A save won the commit. This try runs alone, and takes the step lock first, as every holder
    // of both does.
    const alone = await this.hold();
    this.turn = tryLock(this.dir, "upkeep");
    try {
      if (!this.turn) return await this.removal();
      return await this.eraseNow(options);
    } finally {
      this.letGo();
      await alone.release();
    }
  }

  /** The folder's upkeep lock, while this store holds it. */
  private turn?: Held;

  private letGo(): void {
    this.turn?.release();
    this.turn = undefined;
  }

  /**
   * The step lock for upkeep that needs the tables to itself. A program that holds both locks took
   * the step lock first, so when it is not free the upkeep's is given up and taken again after it.
   * `false` when another program's upkeep came between.
   */
  private async alone(): Promise<{ release(): Promise<void> } | false | undefined> {
    if (!this.layout.documents || this.slot) return undefined;
    const free = await this.tryHold();
    if (free) return free;
    const held = this.turn !== undefined;
    this.letGo();
    // The lock alone: finishing a reset is a step's work, and it waits for the upkeep.
    const alone = this.took(await lock(this.dir, "step", { timeoutMs: this.lockTimeoutMs }));
    if (!held) return alone;
    this.turn = tryLock(this.dir, "upkeep");
    if (this.turn) return alone;
    await alone.release();
    this.tendLater();
    return false;
  }

  private async eraseNow(options: EraseOptions = {}): Promise<RemovalStatus> {
    await this.commit();
    const held = await this.removals();
    const free = options.now ? held : await this.notRebuilding(held);
    const due = free.filter((r) => !r.rewrittenAt);
    const rebuilt = options.built && due.some((r) => r.rebuilding !== undefined);
    const o = { ...options, now: options.now || rebuilt };
    // A sync that removed documents from a folder rewrites its files at once.
    const atOnce = o.removed && !this.remote;
    if (due.length > 0 && (o.now || atOnce || due.some(this.ripe))) {
      await this.forget(due);
      if (this.layout.documents) await this.settleLedger(due);
      else await this.settleIngest();
      await this.rewrite();
      const rewrittenAt = Date.now();
      await this.batch(async () => {
        for (const removal of due) {
          Object.assign(removal, { rewrittenAt, vectors: [], media: [] });
          await this.recordRemoval(removal);
        }
      });
    }
    const cutoff = o.now
      ? Date.now() + 1_000
      : (this.pruning?.cutoff ?? Date.now() - KEEP_VERSIONS_MS);
    const done = held.filter((r) => r.rewrittenAt > 0 && r.rewrittenAt < cutoff);
    if (done.length === 0 && !o.now && !this.pruning && !this.pruneDue())
      return removalStatus(held);
    if (!(await this.prune(cutoff, o.pause))) return removalStatus(held);
    const strays = this.layout.documents && (await this.sweepQueue(cutoff));
    // A copy in a bucket lets go of the files first: the record stays until it has.
    const swept = this.layout.documents
      ? done.length === 0 || !this.copy || (await this.copy.reach(true))
      : ((await o.sweep?.(cutoff, done.at(-1)?.at ?? 0)) ?? true);
    if (!swept || done.length === 0) return removalStatus(held);
    // A queue file too new to tell from one being written may hold a removed document.
    if (strays) {
      this.tendLater();
      return removalStatus(held);
    }
    await this.batch(() => this.unrecordRemovals(done));
    if (!this.layout.documents) return removalStatus(held.filter((r) => !done.includes(r)));
    // The copy in a bucket gets a base without the record; `removal` says so until it has.
    await this.copy?.reach();
    return this.removal();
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
      const own = /^\/[^/]*\//.exec(embedder)?.[0] ?? "";
      return (
        removed.has(own + name) || (unused && unusedIn?.has(own) !== false && !live.has(own + name))
      );
    };
    if (unused) {
      const t = await this.table(this.layout.rowsName, "read");
      const columns = this.layout.spaces.map((s) => s.column);
      const all = t?.query().select(["tree", "sha256", ...columns]);
      if (all)
        for await (const batch of this.layout.documents ? all.where(PARTS) : all)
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
    for (const name of ["vectors", "jobs"])
      if (await (await this.table(name, "read"))?.countRows(stray)) strays.push(name);
    const gone: string[] = [];
    const cache = vectors.size > 0 || unused ? await this.table("vectors", "read") : undefined;
    if (cache)
      for await (const batch of cache.query().where("starts_with(embedder, '/')"))
        for (const row of batch) {
          if (goes(vectors, row.embedder, fingerprint(row.vec.toArray())))
            gone.push(
              `(sha256 = ${sqlString(row.sha256)} AND view = ${sqlString(row.view)} AND embedder = ${sqlString(row.embedder)})`,
            );
        }
    const jobs = new Map<string, Set<string>>();
    const asked = media.size > 0 || unused ? await this.table("jobs", "read") : undefined;
    if (asked)
      for await (const batch of asked
        .query()
        .where("starts_with(embedder, '/')")
        .select(["sha256", "embedder"]))
        for (const { sha256, embedder } of batch)
          if (goes(media, embedder, sha256))
            jobs.set(embedder, (jobs.get(embedder) ?? new Set()).add(sha256));
    const ledger = this.layout.documents ? await this.ledger() : undefined;
    for (const key of ledger?.vendorJobKeys() ?? [])
      if (!key.embedder.startsWith("/") || goes(media, key.embedder, key.sha256))
        ledger!.removeVendorJobs(key.embedder, [key]);
    if (!strays.length && !gone.length && !jobs.size) return;
    await this.batch(async () => {
      for (const name of strays) await this.deleteFrom(name, stray);
      for (let i = 0; i < gone.length; i += FORGET_BATCH)
        await this.deleteFrom("vectors", gone.slice(i, i + FORGET_BATCH).join(" OR "));
      for (const [embedder, set] of jobs) {
        const hashes = [...set];
        for (let i = 0; i < hashes.length; i += FORGET_BATCH)
          await this.deleteFrom(
            "jobs",
            `embedder = ${sqlString(embedder)} AND sha256 IN (${sqlList(hashes.slice(i, i + FORGET_BATCH))})`,
          );
      }
    });
  }

  /**
   * The queue's records of documents that are gone keep their counts, and nothing of the document.
   * One that a later write settled is not done any more.
   */
  private async settleIngest(): Promise<void> {
    if (!(await this.table("ingest", "read"))) return;
    const active = ["queued", "converting", "embedded", "failed"];
    const rows = await this.stagingRead(async () => {
      const t = (await this.table("ingest", "read"))!;
      return t
        .query()
        .where("id != ''")
        .select(["sequence", "collection", "id", "state"])
        .toArray();
    });
    const byCollection = Map.groupBy(rows, (row) => row.collection as string);
    const changes = new Map<number, { state?: string; id?: string }>();
    for (const [collection, items] of byCollection) {
      const last = new Map<string, number>();
      for (const row of items)
        if (row.state === "committed" || row.state === "superseded")
          last.set(row.id, Math.max(last.get(row.id) ?? 0, row.sequence));
      const open = new Set<string>();
      for (const row of items) {
        if (!active.includes(row.state)) continue;
        if (row.sequence < (last.get(row.id) ?? 0)) row.replaced = true;
        else open.add(row.id);
      }
      const ids = [...new Set(items.map((row) => row.id as string))];
      const held = new Set<string>();
      for (let i = 0; i < ids.length; i += FORGET_BATCH)
        for (const source of await this.sourcesByPaths(collection, ids.slice(i, i + FORGET_BATCH)))
          held.add(source.path);
      for (const row of items) {
        const gone = !held.has(row.id) && !open.has(row.id);
        if (gone || row.replaced)
          changes.set(row.sequence, {
            ...(row.replaced && { state: "superseded" }),
            ...(gone && { id: "" }),
          });
      }
    }
    const sequences = [...changes.keys()];
    for (let i = 0; i < sequences.length; i += FORGET_BATCH) {
      const records = await this.ingestRows(sequences.slice(i, i + FORGET_BATCH));
      const next = records.map((row) => {
        const { input: _input, ...kept } = JSON.parse(String(row.details ?? "{}"));
        const change = changes.get(row.sequence as number);
        return {
          ...row,
          ...change,
          open: Number(isOpen(change?.state ?? row.state, kept)),
          stagedBytes: 0,
          details: JSON.stringify(kept),
        };
      });
      await this.batch(() => this.putIngest(next));
    }
  }

  /**
   * The ledger's settled rows keep their counts and nothing that names a removed document. Then the
   * file beside the ledger is folded in, which is where a cleared row's bytes stay until then.
   */
  private async settleLedger(removals: Removal[]): Promise<void> {
    const ledger = await this.ledger(true);
    for (const tree of new Set(removals.flatMap((removal) => Object.keys(removal.ids ?? {})))) {
      const ids = [...new Set(removals.flatMap((removal) => removal.ids?.[tree] ?? []))];
      const kept = new Set(ledger.waiting(tree).map(({ id }) => id));
      for (let i = 0; i < ids.length; i += FORGET_BATCH)
        for (const { path } of await this.sourcesByPaths(tree, ids.slice(i, i + FORGET_BATCH)))
          kept.add(path);
      ledger.erase(
        tree,
        ids.filter((id) => !kept.has(id)),
      );
    }
    // Early, and it may be refused: the one that counts follows the erasure's record.
    ledger.checkpoint();
  }

  /**
   * Deletes the queue files from before `cutoff` that no waiting work names. Answers whether one
   * was left for being too new.
   */
  private async sweepQueue(cutoff: number): Promise<boolean> {
    // A file is written before the ledger names it, so a new one is never a stray, whatever the
    // caller's hurry. What a removed document was sent in went when its work was settled.
    const before = Math.min(cutoff, Date.now() - KEEP_VERSIONS_MS);
    // Media that was sent and that no job came to name.
    await (await import("./parts.ts")).sweepParts(this.dir);
    this.copy?.forgetAhead();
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
    const files = this.remote
      ? await this.remote.errand((journal) => journal.marked(name))
      : await readdir(join(this.dir, `${name}.lance`, "_deletions")).catch(() => []);
    // A deletion file is named after the fragment whose rows it marks.
    return [...new Set(files.map((file) => file.split("-")[0]!))].filter((f) => /^\d+$/.test(f));
  }

  /**
   * Takes what was deleted out of every table's files: writes the rows left in files with deleted
   * ones to new files, and builds the indexes again, which hold the words, vectors and names of
   * deleted rows too. The replaced files stay until `prune`. In a bucket each step is saved, so one
   * that is interrupted goes on from there.
   */
  private async rewrite(): Promise<void> {
    for (const table of await this.tablesHeld()) {
      if (table === EMBEDDER_TABLE || table === REMOVALS_TABLE) continue;
      const files = await this.marked(table);
      const steps: Rework[] = [];
      for (let i = 0; i < files.length; i += REWRITE_FILES)
        steps.push({ files: files.slice(i, i + REWRITE_FILES) });
      const t = (await this.table(table, "read"))!;
      for (const { name, columns } of await t.listIndices())
        steps.push({ index: name, column: columns[0]! });
      steps.push({ settle: true });
      if (this.remote)
        await this.remote.errand((journal) =>
          journal.finish(steps.map((payload) => ({ table, kind: "upkeep", payload }))),
        );
      else for (const step of steps) await this.rework(t, step);
    }
  }

  private async rework(t: Lance.Table, step: Rework, guard: () => void = () => {}): Promise<void> {
    if ("files" in step) {
      // The high half of a row id is its file. Updating every row writes them to a new one.
      const where = step.files
        .map(BigInt)
        .map((file) => `(_rowid >= ${file << 32n} AND _rowid < ${(file + 1n) << 32n})`)
        .join(" OR ");
      const column = (await t.schema()).fields[0]!.name;
      if (!(await t.countRows(where))) return;
      guard();
      await t.update({ where, valuesSql: { [column]: column } });
    } else if ("index" in step) {
      const empty = (await t.countRows()) === 0;
      guard();
      if (empty) await t.dropIndex(step.index);
      else await t.createIndex(step.column, { config: this.indexOf(step.column), replace: true });
    } else {
      // A version records the change that made it, and a deletion's names what it deleted.
      guard();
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
   * whether it is through: with `pause` a bucket's tables can be spread over several calls.
   */
  private async prune(cutoff: number, pause?: () => boolean): Promise<boolean> {
    const { remote } = this;
    if (!remote) {
      // Files no version names are deleted here, so no write may be in flight.
      const alone = await this.alone();
      if (alone === false) return false;
      try {
        const kept = await this.keptFrom(cutoff);
        for (const name of await this.tablesHeld())
          await pruneTable((await this.table(name, "read"))!, kept);
      } finally {
        await alone?.release();
      }
      return true;
    }
    const held = await this.tablesHeld();
    if (this.pruning?.cutoff !== cutoff) {
      this.pruning = { cutoff, tables: held };
      this.prunedAt = remote.commits;
    } else this.pruning.tables = this.pruning.tables.filter((name) => held.includes(name));
    const { tables } = this.pruning;
    while (tables.length) {
      const some = pause ? tables.slice(0, 1) : [...tables];
      await this.pruneStep((journal) =>
        journal.finish(
          some.map((table) => ({ table, kind: "upkeep", payload: { prune: cutoff } })),
        ),
      );
      tables.splice(0, some.length);
      if (pause?.()) return false;
    }
    await this.pruneStep((journal) => journal.sweep(cutoff));
    this.pruning = undefined;
    return true;
  }

  private async pruneStep(run: Parameters<LanceCommit["errand"]>[0]) {
    try {
      await this.remote!.errand(run);
    } catch (error) {
      // A failure gives up the lease unreleased, so the next pruning waits for more writes.
      this.pruning = undefined;
      throw error;
    }
  }

  /** A bucket's pruning that is under way: the tables still to do. */
  private pruning: { cutoff: number; tables: string[] } | undefined;

  /** Whether a pruning was left part way. */
  get pruningLeft(): boolean {
    return this.pruning !== undefined;
  }

  /** A folder prunes with each write. A bucket gathers replaced versions, so it does now and then. */
  private pruneDue(): boolean {
    return this.remote !== undefined && this.remote.commits - this.prunedAt >= PRUNE_WRITES;
  }
  /** How many batches a bucket had taken at its last pruning. A new process does not know, so it prunes early. */
  private prunedAt = 1 - PRUNE_WRITES;

  async reset(o: { keepVectors: boolean; tree?: string }): Promise<void> {
    if (!this.remote) await this.guard("modify");
    const names = [...this.ownTables, ...(o.keepVectors ? [] : ["vectors", "jobs"])];
    if (this.remote)
      return this.batch(async () => {
        await this.forgetUnused(undefined, o.keepVectors ? o.tree : undefined);
        for (const name of names) await this.deleteFrom(name, "true");
      });
    if (await this.table(this.layout.rowsName, "read"))
      await this.forgetUnused(undefined, o.keepVectors ? o.tree : undefined);
    if (this.layout.documents && !o.keepVectors) (await this.ledger())?.clearVendorJobs();
    // What the dropped rows leave behind is recorded before they go, and nothing waits for them.
    await this.commit();
    // The record of the embedders is the folder's, wherever it was written.
    for (const name of await this.documentTables())
      if (name !== this.layout.rowsName)
        await (await this.table(name, "modify"))?.delete(`key = ${sqlString(EMBEDDERS_KEY)}`);
    if (this.layout.documents) return this.quiet(() => this.drop(names));
    await this.drop(names);
  }

  private async drop(names: string[]): Promise<void> {
    // In the ledger first: a reset that is killed in a drop is finished by the next step.
    const ledger = this.layout.documents ? await this.ledger() : undefined;
    ledger?.write(() => {
      for (const name of names) {
        ledger.fact(HAS + name, false);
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
   * Drops the local tables with a file that is missing or unreadable, so that a rebuild can write
   * them again, and every table when that is the format record. The rows, the source versions and
   * the build record describe each other and go together. The caller holds the write lock.
   */
  async dropDamaged(): Promise<void> {
    if (this.remote) return;
    const present = (await readdir(this.dir).catch(() => []))
      .filter((name) => name.endsWith(".lance"))
      .map((name) => name.slice(0, -6));
    // The rows, the source versions and the build record describe each other and go together.
    const together = this.ownTables.filter((name) => name !== EMBEDDER_TABLE);
    const drop = new Set<string>();
    const known = [FORMAT_TABLE, ...this.ownTables, "vectors", "jobs", "ingest", REMOVALS_TABLE];
    for (const name of known) {
      if (!present.includes(name) || drop.has(name) || !(await this.isDamaged(name))) continue;
      if (name === FORMAT_TABLE) for (const every of present) drop.add(every);
      else if (together.includes(name)) for (const one of together) drop.add(one);
      else drop.add(name);
    }
    // A documents table that is gone altogether is rebuilt from nothing.
    const { rowsName } = this.layout;
    const ledger = this.layout.documents ? await this.bare() : undefined;
    // One transaction decides it: the documents table goes, and what is dropped.
    ledger?.write(() => {
      if (drop.has(rowsName) || !present.includes(rowsName)) ledger.fact(HAS + rowsName, false);
      for (const name of drop) ledger.fact(DROPPING + name);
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
      ledger?.write(() => {
        for (const name of drop) ledger.fact(DROPPING + name, false);
        ledger.dropped([...drop]);
      });
      this.db = undefined;
    };
    await (this.layout.documents ? this.quiet(remove) : remove());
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
      if (o.keepVectors && (await this.stagingRead(() => this.table(this.layout.rowsName, "read"))))
        await this.forgetUnused(tree, tree);
      const { documents, rowsName, sourcesName } = this.layout;
      // A collection can hold more documents than one commit should name, so each page is one.
      const paged = {
        removePaths: (tree: string, paths: string[]) =>
          this.removePaths(tree, paths).then(() => this.commit()),
        removeSources: (tree: string, paths: string[]) =>
          this.removeSources(tree, paths).then(() => this.commit()),
        sourcePaths: (tree: string, origin: string) => this.sourcePaths(tree, origin),
      };
      await resetOriginPaths(
        documents ? paged : this,
        tree,
        origin,
        this.paths(rowsName, this.parts(scope)!),
        async (paths) => {
          const keep = new Set<string>();
          const where = `${scope} AND ${documents ? "_origin" : "origin"} != ${sqlString(origin)} AND path IN (${sqlList(paths)})`;
          for await (const page of this.paths(documents ? rowsName : sourcesName, where)) {
            for (const path of page) keep.add(path);
          }
          return keep;
        },
        () => this.clearBuild(tree, o),
      );
    });
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    return this.batch(async () => {
      const where = `tree = ${sqlString(tree)}`;
      await this.forgetUnused(tree, o.keepVectors ? tree : undefined);
      // In a folder this takes the collection's parts, documents and build record.
      if (this.layout.documents) await this.change((changes) => changes.remove({ tree }));
      else
        for (const name of [this.layout.rowsName, this.layout.sourcesName]) {
          await this.deleteFrom(name, where);
        }
      await this.clearBuild(tree, o);
    });
  }

  private async clearBuild(tree: string, o: { keepVectors: boolean }): Promise<void> {
    await this.clearBuiltFrom(tree);
    if (!o.keepVectors) {
      const own = `starts_with(embedder, ${sqlString(cachePrefix(tree))})`;
      await this.deleteFrom("vectors", own);
      if (this.layout.documents) (await this.ledger())?.clearVendorJobs(cachePrefix(tree));
      else await this.deleteFrom("jobs", own);
    }
  }

  /** Closes the open tables and the connection. */
  close(): void {
    this.closed = true;
    this.copy?.close();
    clearTimeout(this.tendTimer);
    this.opened?.then((book) => book.close()).catch(() => {});
    this.opened = undefined;
    this.book = undefined;
    this.warmed = false;
    this.remote?.close();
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
