/**
 * The LanceDB store: one rows table per embedder, revision and field declaration, with its own
 * `sources` table for freshness and `built` table recording what each tree's rows were built
 * from, and one `vectors` table caching vectors by content and embedder. A changed declaration
 * means fresh tables, rebuilt from the source. LanceDB is pinned
 * exactly and imported only after the platform check.
 *
 * Filesystem writers hold the package write lock. Remote writers acquire a fenced lease.
 * Reads never create, repair or write anything.
 */
import { checkDeadline } from "./deadline.ts";
import { mkdir, mkdtemp, opendir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type * as Arrow from "apache-arrow";
import type * as Lance from "@lancedb/lancedb";
import { GroveIndexError, isDamage } from "./errors.ts";
import { defaultCacheLimit } from "./memory.ts";
import { queryText } from "./portable.ts";
import type { CommitLayout, CommitStep } from "./commit-intent.ts";
import { LanceCommit } from "./lance-commit.ts";
import { readLease } from "./lease.ts";
import type { Retention } from "./hosted/route.ts";
import {
  applyFormat,
  checkFormat,
  FORMAT_TABLE,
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

export interface LanceModules {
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

/** One session for the process: three quarters of the limit for the index cache, the rest for metadata. */
function sharedSession(lancedb: typeof Lance): Lance.Session {
  const limit = cacheLimit();
  if (shared?.limit !== limit || shared.lancedb !== lancedb) {
    const index = Math.floor((limit * 3) / 4);
    shared = {
      limit,
      lancedb,
      session: new lancedb.Session(BigInt(index), BigInt(limit - index)),
    };
  }
  return shared.session;
}

const sessionOption = (lancedb: typeof Lance): { session: Lance.Session } => ({
  session: sharedSession(lancedb),
});

const sqlString = (s: string): string => `'${s.replaceAll("'", "''")}'`;
const sqlList = (xs: string[]): string => xs.map(sqlString).join(", ");
const byKey = (a: { key: string }, b: { key: string }): number =>
  a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/**
 * Bumped whenever the tables' columns change, so tables of another layout are never opened. Bump
 * `FORMAT_VERSION` with it, and bring older indexes along: see `test/index-layout.test.ts`.
 */
const LAYOUT = "4";

const safe = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, "_");

/** The rows table's vector column of the space `id`: readable, and unique per id through its hash. */
const vectorColumn = (id: string): string =>
  `${VECTOR_COLUMN_PREFIX}${safe(id)}_${sha256Hex(id).slice(0, 12)}`;

type TableKey = { id: string; revision: string };

/** LanceDB takes 128 characters: the longest prefix and the hash leave this much for the model. */
const NAME_LIMIT = 128 - "sources_".length - 13;

const tableSuffix = (embedders: TableKey[], fields: Fields): string => {
  const hash = sha256Hex(
    JSON.stringify({
      layout: LAYOUT,
      spaces: embedders.map((e) => [e.id, e.revision]),
      fields: Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)),
    }),
  );
  const first = embedders[0];
  const name = `${safe(first?.id ?? "")}_${safe(first?.revision ?? "")}`;
  return `${name.slice(0, NAME_LIMIT)}_${hash.slice(0, 12)}`;
};

/** `rows_<id>_<revision>_<hash of every space, the fields and the layout>`, safe for a table name. */
export function rowsTableName(embedders: TableKey[], fields: Fields): string {
  return `rows_${tableSuffix(embedders, fields)}`;
}

/**
 * `sources_…` and `built_…`: freshness and built-from belong to one rows table, so one
 * embedder's index is never judged by what another indexed.
 */
export function sourcesTableName(embedders: TableKey[], fields: Fields): string {
  return `sources_${tableSuffix(embedders, fields)}`;
}

export function builtTableName(embedders: TableKey[], fields: Fields): string {
  return `built_${tableSuffix(embedders, fields)}`;
}

/** The table recording which embedders made the store's vectors, one row per space in order. */
const EMBEDDER_TABLE = "embedders";

type Mode = "read" | "modify" | "write";

function tableLayout({ embedders, fields }: CommitLayout) {
  return {
    rowsName: rowsTableName(embedders, fields),
    sourcesName: sourcesTableName(embedders, fields),
    builtName: builtTableName(embedders, fields),
    fields: checkFields(fields),
    spaces: embedders.map(({ id, dimension }) => ({ id, dimension, column: vectorColumn(id) })),
  };
}

/** The field metadata key that records how a rows table's full-text index is built. */
const FULL_TEXT_KEY = "groveindex:fulltext";

/**
 * The full-text index of new rows tables: ICU finds CJK and Thai words, its split variant also
 * splits at punctuation as `simple` did (so "song" finds song.mp3), and stop words stay so
 * "the who" matches.
 */
const FULL_TEXT: Partial<Lance.FtsOptions> = {
  withPosition: true,
  baseTokenizer: "icu/split",
  language: "English",
  maxTokenLength: 40,
  lowercase: true,
  stem: true,
  removeStopWords: false,
  asciiFolding: true,
};

/** What LanceDB 0.42 built by default for a rows table with no record, spelled out so a later default cannot change it. */
const LEGACY_FULL_TEXT: Partial<Lance.FtsOptions> = {
  withPosition: true,
  baseTokenizer: "simple",
  language: "English",
  maxTokenLength: 40,
  lowercase: true,
  stem: true,
  removeStopWords: true,
  asciiFolding: true,
};

/** The full-text index the table was made with, so a rebuild never changes its tokenizer. */
async function fullTextIndex(t: Lance.Table, lancedb: typeof Lance): Promise<Lance.Index> {
  const field = (await t.schema()).fields.find((f) => f.name === "_searchText");
  const saved = field?.metadata.get(FULL_TEXT_KEY);
  return lancedb.Index.fts(saved ? JSON.parse(saved) : LEGACY_FULL_TEXT);
}

// Stop words are indexed so a query made only of them is found. In a query with other words, the
// words the earlier English filter dropped are ignored, as they were, so they do not raise
// documents that share only them. The old filter's length limit is lifted here, so a long unspaced
// run (a Japanese clause is one `simple` token) counts as a word, not as a stop word.
async function withoutStopWords(words: string, lancedb: typeof Lance): Promise<string> {
  const { withPosition: _, ...old } = LEGACY_FULL_TEXT;
  const legacy = { ...old, maxTokenLength: 2 ** 31 - 1 };
  const tokens = words.split(/\s+/).filter(Boolean);
  const isStop = await Promise.all(
    tokens.map(async (t) =>
      /[\p{L}\p{N}]/u.test(t) ? (await lancedb.tokenize(t, legacy)).length === 0 : false,
    ),
  );
  const hasOther = tokens.some((t, i) => /[\p{L}\p{N}]/u.test(t) && !isStop[i]);
  return hasOther ? tokens.filter((_, i) => !isStop[i]).join(" ") : words;
}

/**
 * A search for these words. Each quoted run is a phrase every match must hold, and the other
 * words raise its score. Undefined when there is no word to look for.
 */
async function fullText(
  text: string,
  lancedb: typeof Lance,
): Promise<Lance.FullTextQuery | undefined> {
  const { phrases, words: rest } = queryText(text);
  const { BooleanQuery, MatchQuery, Occur, PhraseQuery } = lancedb;
  const words = rest
    ? new MatchQuery(await withoutStopWords(rest, lancedb), "_searchText")
    : undefined;
  if (phrases.length === 0) return words;
  return new BooleanQuery([
    ...phrases.map((p): [Lance.Occur, Lance.FullTextQuery] => [
      Occur.Must,
      new PhraseQuery(p, "_searchText"),
    ]),
    ...(words ? ([[Occur.Should, words]] as [Lance.Occur, Lance.FullTextQuery][]) : []),
  ]);
}

/** The rows a compacted fragment aims for. A small write rewrites fragments below it, not the table. */
const FRAGMENT_ROWS = 8192;
/** How long a replaced version stays on disk, for the reads still using it. */
const KEEP_VERSIONS_MS = 10 * 60_000;

/**
 * The vectors a column holds before it gets a vector index. A search compares fewer than this one
 * by one, which is as fast and misses nothing.
 */
const VECTOR_INDEX_ROWS = 10_000;
/**
 * How much of a vector index a search reads, from 0 to 1. On 100,000 real passages this found every
 * one of the ten nearest for 400 questions (docs/bench.md), and takes little longer than less.
 */
const SEARCH_EFFORT = 0.9;

/** A smaller table of a bucket is read whole faster than through an index of ids. */
const SCALAR_INDEX_ROWS = 1000;

/** How many small files a table of a bucket gathers before they are merged. Each write adds one. */
const SMALL_FILES = 32;

/** Each write to a folder adds a part to a vector index. A search reads them all, so past this many it is built again. */
const INDEX_PARTS = 32;

/**
 * Whether an index has fallen behind: the rows outside it pass a quarter of those in it. Searches
 * compare those rows one by one, so they are found all the same.
 */
const behind = (stats: { numIndexedRows: number; numUnindexedRows: number }) =>
  stats.numUnindexedRows > Math.max(1000, stats.numIndexedRows / 4);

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
  const optimize = () =>
    t.optimize({
      cleanupOlderThan: new Date(replacedBefore),
      compactionOptions: { targetRowsPerFragment: FRAGMENT_ROWS },
    });
  try {
    await optimize();
  } catch (error) {
    if (!foundNoVectors(error)) throw error;
    for (const { columns, indexType } of await t.listIndices())
      if (indexType === "IvfFlat") await touchVector(t, columns[0]!);
    await optimize();
  }
}

/**
 * LanceDB can fail to add rows to a vector index when none of them has a vector: it looks for a
 * temporary file it did not write.
 */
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
    this.storageOptions = options.storageOptions;
    if (options.remote) {
      this.remote = new LanceCommit(
        dir,
        options.storageOptions ?? {},
        () => this.connection(),
        (step, guard, layout) => this.apply(step, guard, layout),
        () => this.format(),
        origin,
      );
    }
  }

  /**
   * Opens the store at `dir` without writing. On darwin-x64 it refuses with
   * `platform_unsupported` before LanceDB is imported.
   */
  static async open(dir: string, options: LanceStoreOptions): Promise<LanceStore> {
    assertSupportedPlatform(options.platform);
    checkFields(options.fields);
    const m = await (options.importLance ?? importLanceDefault)();
    return new LanceStore(dir, m, options);
  }

  private schemas(name: string, layout = this.layout): Arrow.Schema {
    const { Schema, Field, Utf8, Float32, Float64, FixedSizeList, List } = this.m.arrow;
    const str = (n: string, nullable = true) => new Field(n, new Utf8(), nullable);
    const num = (n: string) => new Field(n, new Float64(), false);
    const vec = (n: string, dimension: number) =>
      new Field(n, new FixedSizeList(dimension, new Field("item", new Float32(), true)), true);
    if (name === layout.rowsName) {
      return new Schema([
        str("key", false),
        str("tree", false),
        str("id", false),
        str("uri", false),
        str("path", false),
        str("sha256", false),
        str("view"),
        str("viewKind", false),
        str("viewAnchor"),
        str("text"),
        new Field(
          "_searchText",
          new Utf8(),
          true,
          new Map([[FULL_TEXT_KEY, JSON.stringify(FULL_TEXT)]]),
        ),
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
    for (const name of [
      this.layout.rowsName,
      this.layout.sourcesName,
      this.layout.builtName,
      EMBEDDER_TABLE,
      "vectors",
      "jobs",
    ]) {
      checkDeadline();
      signal?.throwIfAborted();
      await this.table(name, "read");
    }
  }

  private async connection(): Promise<Lance.Connection> {
    checkDeadline();
    // Strong consistency: every read sees what another process committed.
    this.db ??= await this.m.lancedb.connect(this.dir, {
      readConsistencyInterval: 0,
      ...sessionOption(this.m.lancedb),
      ...(this.storageOptions && { storageOptions: this.storageOptions }),
    });
    checkDeadline();
    return this.db;
  }

  format(): Promise<IndexFormat | undefined> {
    return this.guard("read");
  }

  private async guard(mode: Mode): Promise<IndexFormat | undefined> {
    // Listing local tables through a connection would create a missing root on read.
    const names = this.remote
      ? await (await this.connection()).tableNames()
      : (
          await readdir(this.dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return [];
            throw error;
          })
        )
          .filter((entry) => entry.isDirectory() && entry.name.endsWith(".lance"))
          .map((entry) => entry.name.slice(0, -6));
    if (names.includes(FORMAT_TABLE))
      return checkFormat(await this.connection(), !this.remote && mode !== "read", this.tables);
    this.tables.get(FORMAT_TABLE)?.close();
    this.tables.delete(FORMAT_TABLE);
    if (names.length) throw unsupportedFormat();
    if (this.remote || mode !== "write") return undefined;

    // Lance creates a visible directory before committing its first manifest. Publish both
    // together so concurrent readers see either a new root or a complete format record.
    this.db = undefined;
    await mkdir(this.dir, { recursive: true });
    const staging = await mkdtemp(join(this.dir, ".format-"));
    try {
      const db = await this.m.lancedb.connect(staging, sessionOption(this.m.lancedb));
      let record: IndexFormat;
      try {
        record = await initializeFormat(db);
      } finally {
        db.close();
      }
      const folder = `${FORMAT_TABLE}.lance`;
      await rename(join(staging, folder), join(this.dir, folder));
      return record;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  /**
   * The table, or undefined when it is missing in read mode. A table folder without
   * `_versions` (found by stat), or a store folder deleted under an open handle, means rebuild:
   * a writer recreates the table, and recreating the rows table also forgets `sources`, so the
   * next freshness pass re-adds every file.
   */
  private async table(name: string, mode: Mode): Promise<Lance.Table | undefined> {
    checkDeadline();
    await this.guard(mode);
    const folder = join(this.dir, `${name}.lance`);
    const present = this.remote
      ? (await (await this.connection()).tableNames()).includes(name)
      : await stat(join(folder, "_versions")).then(
          () => true,
          () => false,
        );
    checkDeadline();
    if (present) {
      const open = this.tables.get(name);
      if (open) return open;
      const t = await (await this.connection()).openTable(name);
      this.tables.set(name, t);
      return t;
    }
    this.tables.delete(name);
    if (mode !== "write") return undefined;
    if (this.remote) throw new Error("Remote creation requires a commit intent");
    await rm(folder, { recursive: true, force: true });
    if (name === this.layout.rowsName) {
      this.tables.delete(this.layout.sourcesName);
      await rm(join(this.dir, `${this.layout.sourcesName}.lance`), {
        recursive: true,
        force: true,
      });
    }
    // A deleted store folder leaves the connection pointing at nothing; connect afresh.
    this.db = undefined;
    const t = await (await this.connection()).createEmptyTable(name, this.schemas(name), {
      mode: "overwrite",
    });
    this.tables.set(name, t);
    return t;
  }

  private scalarColumns(name: string, layout = this.layout): string[] {
    if (name === layout.rowsName) return ["tree", "key", "id", "uri", "path", "sha256"];
    if (name === layout.sourcesName) return ["tree", "path", "origin"];
    if (name === "vectors" || name === "jobs") return ["embedder", "sha256"];
    return [];
  }

  async batch(work: (recovered?: boolean) => Promise<void>): Promise<void> {
    if (this.remote) return this.remote.batch(() => work(true));
    await work();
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
  ): Promise<boolean> {
    const { table: name, kind, payload } = step;
    const db = await this.connection();
    // An interrupted write can have made the table already.
    if (kind === "create" && (await db.tableNames()).includes(name)) return false;
    if (name === FORMAT_TABLE) return applyFormat(db, step, guard);
    // Another collection can take over this tenant while the original batch is pending.
    const layout = origin ? tableLayout(origin) : this.layout;
    const schema = this.schemas(name, layout);
    if (kind === "create" && payload === null) {
      guard();
      (await db.createEmptyTable(name, schema)).close();
      return true;
    }
    const t = await db.openTable(name);
    try {
      const persisted = await t.schema();
      const actual = new Map(persisted.fields.map((field) => [field.name, String(field.type)]));
      if (
        persisted.fields.length !== schema.fields.length ||
        schema.fields.some((f) => actual.get(f.name) !== String(f.type))
      )
        throw new Error("Incompatible Lance table layout");
      if (kind === "merge" && Array.isArray(payload) && payload.length) {
        const data = this.m.lancedb.makeArrowTable(payload as Record<string, unknown>[], {
          schema: persisted,
        });
        const on = this.mergeColumns(name, layout);
        await t
          .mergeInsert(on)
          .whenMatchedUpdateAll()
          .whenNotMatchedInsertAll()
          .execute(data, { timeoutMs: guard() });
      } else if (kind === "delete" && typeof payload === "string") {
        guard();
        // Lance commits a version even when no rows match.
        await t.delete(payload);
      } else if (kind === "upkeep") {
        await this.maintain(t, name, guard, layout);
      } else throw new Error("Invalid Lance commit operation");
      return true;
    } finally {
      t.close();
    }
  }

  private vectorIndex(): Lance.Index {
    return this.m.lancedb.Index.ivfFlat({ distanceType: "cosine" });
  }

  /** The vector columns of the rows that are due an index: a first one, or one built again. */
  private async vectorsDue(t: Lance.Table, layout = this.layout): Promise<string[]> {
    if ((await t.countRows()) < VECTOR_INDEX_ROWS) return [];
    const indices = await t.listIndices();
    const due: string[] = [];
    for (const { column } of layout.spaces) {
      const index = indices.find((i) => i.columns.includes(column));
      const stats = index && (await t.indexStats(index.name));
      if (
        stats
          ? (stats.numIndices ?? 1) > INDEX_PARTS || behind(stats)
          : (await t.countRows(`${column} IS NOT NULL`)) >= VECTOR_INDEX_ROWS
      )
        due.push(column);
    }
    return due;
  }

  /**
   * Makes the indexes a table of a bucket lacks, and brings the others up to date and merges its
   * small files once enough of either has gathered. It never deletes a version: a write that was
   * interrupted goes back to the one before it.
   */
  private async maintain(
    t: Lance.Table,
    name: string,
    guard: () => void,
    layout = this.layout,
  ): Promise<void> {
    const count = await t.countRows();
    if (!count) return;
    const { Index } = this.m.lancedb;
    const make: Lance.Table["createIndex"] = (...args) => {
      guard();
      return t.createIndex(...args);
    };
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    if (name === layout.rowsName && !have.has("_searchText"))
      await make("_searchText", { config: await fullTextIndex(t, this.m.lancedb) });
    if (count >= SCALAR_INDEX_ROWS)
      for (const column of this.scalarColumns(name, layout))
        if (!have.has(column)) await make(column, { config: Index.btree() });
    if (name === layout.rowsName)
      for (const column of await this.vectorsDue(t, layout))
        await make(column, { config: this.vectorIndex(), replace: true });
    const { numSmallFragments } = (await t.stats()).fragmentStats;
    let due = numSmallFragments > SMALL_FILES;
    for (const { name: index } of due ? [] : await t.listIndices()) {
      const stats = await t.indexStats(index);
      due ||= stats !== undefined && behind(stats);
    }
    if (!due) return;
    guard();
    await compact(t, false, 0);
  }

  private mergeColumns(name: string, layout = this.layout): string | string[] {
    if (name === layout.rowsName) return "key";
    if (name === layout.sourcesName) return ["tree", "path"];
    if (name === layout.builtName) return "tree";
    if (name === EMBEDDER_TABLE) return "position";
    if (name === "ingest") return "sequence";
    return ["sha256", "view", "embedder"];
  }

  private async mergeInto(name: string, records: Record<string, unknown>[]): Promise<void> {
    if (records.length === 0) return;
    if (this.remote)
      return this.remote.batch(async (steps) => {
        const t = await this.table(name, "read");
        if (!t && !steps.some((s) => s.table === name && s.kind === "create"))
          steps.push({ table: name, kind: "create", payload: null });
        steps.push({ table: name, kind: "merge", payload: records as CommitStep["payload"] });
      });
    const on = this.mergeColumns(name);
    const t = (await this.table(name, "write")) as Lance.Table;
    const data = this.m.lancedb.makeArrowTable(records, { schema: this.schemas(name) });
    await t.mergeInsert(on).whenMatchedUpdateAll().whenNotMatchedInsertAll().execute(data);
    // Train on the first write. A cache write can outlive an interrupted indexing batch.
    const columns = this.scalarColumns(name);
    if (columns.length === 0) return;
    const have = new Set((await t.listIndices()).flatMap((i) => i.columns));
    for (const column of columns) {
      if (!have.has(column)) await t.createIndex(column, { config: this.m.lancedb.Index.btree() });
    }
    if (have.size > 0 && (name === "jobs" || name === "vectors")) await compact(t, true);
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
        _searchText: r.searchText ?? r.text ?? null,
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
        o[s.column] = v ? Array.from(v) : null;
      }
      return o;
    });
    await this.mergeInto(this.layout.rowsName, records);
  }

  async remove(keys: string[]): Promise<void> {
    if (keys.length > 0) await this.deleteFrom(this.layout.rowsName, `key IN (${sqlList(keys)})`);
  }

  async removePaths(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.deleteFrom(
      this.layout.rowsName,
      `tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`,
    );
  }

  private toRow(o: Record<string, unknown>): StoredRow {
    checkDeadline();
    const list = (v: unknown) => (v as { toArray(): ArrayLike<unknown> }).toArray();
    const present = (v: unknown) => v !== null && v !== undefined;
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
    o: Pick<StoreQuery, "vectors"> = {},
  ): AsyncIterable<Hit[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (t) yield* this.scanRows(t, compileFilter(filter, this.layout.fields), o.vectors);
  }

  async *names(filter: FilterTerm[]): AsyncIterable<RowName[]> {
    const t = await this.table(this.layout.rowsName, "read");
    if (!t) return;
    const where = compileFilter(filter, this.layout.fields);
    const query = t.query().select(["key", "tree", "id", "path", "view", "viewKind"]);
    for await (const batch of where ? query.where(where) : query) {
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

  /** The columns a read of rows takes: the vectors only when it asked for them. */
  private columns(vectors = false): string[] {
    const names = this.schemas(this.layout.rowsName).fields.map((f) => f.name);
    return vectors ? names : names.filter((n) => !n.startsWith(VECTOR_COLUMN_PREFIX));
  }

  private async *scanRows(t: Lance.Table, where?: string, vectors?: boolean): AsyncIterable<Hit[]> {
    const all = t.query().select(this.columns(vectors));
    const query = where ? all.where(where) : all;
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
    const t = await this.table(this.layout.rowsName, "read");
    checkDeadline();
    if (!t) return [];
    const where = [
      q.kinds ? (q.kinds.length > 0 ? `viewKind IN (${sqlList(q.kinds)})` : "1 = 0") : undefined,
      compileFilter(q.filter ?? [], this.layout.fields),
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
        .select([...this.columns(q.vectors), "_distance"])
        .limit(q.limit);
      // A filter that leaves too few matches in the nearest partitions reads further ones.
      if (named(q.filter)) vq = vq.bypassVectorIndex();
      else vq = vq.searchEffort(SEARCH_EFFORT).maximumNprobes(0);
      if (where) vq = vq.where(where);
      const found = (await vq.toArray()) as Record<string, unknown>[];
      hits = found.map((o) => ({ row: this.toRow(o), score: 1 - (o._distance as number) }));
    } else if (q.text !== undefined) {
      const search = await fullText(q.text, this.m.lancedb);
      if (search === undefined) return [];
      checkDeadline();
      let fq = t
        .query()
        .fullTextSearch(search)
        .select([...this.columns(q.vectors), "_score"])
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
      for await (const page of this.scanRows(t, where, q.vectors)) {
        hits.push(...page);
        if (hits.length > 2 * q.limit + 1024) first();
      }
      first();
      return hits;
    }
    // Ties break by key, so equal stores answer in equal order.
    return hits.sort((a, b) => b.score - a.score || byKey(a.row, b.row));
  }

  async embedders(): Promise<EmbedderRecord[]> {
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
    const rows = records.map((r, position) => ({
      position,
      ...r,
      retention: r.retention ?? null,
      localEndpoint: r.localEndpoint ? JSON.stringify(r.localEndpoint) : null,
    }));
    if (this.remote)
      return this.batch(async () => {
        await this.deleteFrom(EMBEDDER_TABLE, "id IS NOT NULL");
        await this.mergeInto(EMBEDDER_TABLE, rows);
      });
    let t = (await this.table(EMBEDDER_TABLE, "write")) as Lance.Table;
    // Older ledgers lack the endpoint column. Each write replaces all records.
    if (!(await t.schema()).fields.some((f) => f.name === "localEndpoint")) {
      this.tables.delete(EMBEDDER_TABLE);
      t = await (await this.connection()).createEmptyTable(
        EMBEDDER_TABLE,
        this.schemas(EMBEDDER_TABLE),
        { mode: "overwrite" },
      );
      this.tables.set(EMBEDDER_TABLE, t);
    }
    await t.delete("id IS NOT NULL");
    if (rows.length === 0) return;
    await t.add(this.m.lancedb.makeArrowTable(rows, { schema: this.schemas(EMBEDDER_TABLE) }));
  }

  /** Whether this collection has documents, and only in tables made for other embedders or fields. */
  async heldByAnotherLayout(tree: string): Promise<boolean> {
    if (!(await this.guard("read"))) return false;
    checkDeadline();
    const names = (await (await this.connection()).tableNames()).filter((n) =>
      n.startsWith("sources_"),
    );
    const holds = async (name: string) => {
      checkDeadline();
      const table = await this.table(name, "read");
      return ((await table?.countRows(`tree = ${sqlString(tree)}`)) ?? 0) > 0;
    };
    const own = this.layout.sourcesName;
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
    // A store keeps one sources/built pair per table layout (embedders and fields). A store
    // opened with a layout (an index's) counts only its own; one opened without (a listing
    // from a store spec) takes, per collection, the layout whose ledgers were written last.
    const own = this.layout.rowsName.slice("rows_".length);
    const layouts =
      this.layout.spaces.length > 0
        ? [own]
        : [...names].flatMap((n) => {
            const m = /^rows_(.+)$/.exec(n);
            return m ? [m[1]!] : [];
          });
    const chosen = new Map<string, { at: number; record: CollectionRecord }>();
    for (const layout of layouts.sort()) {
      checkDeadline();
      if (!names.has(`rows_${layout}`)) continue;
      const found = new Map<string, CollectionRecord>();
      const entry = (name: string): CollectionRecord => {
        let e = found.get(name);
        if (!e) found.set(name, (e = { name, documents: 0, builtFrom: null }));
        return e;
      };
      let at = 0;
      for (const kind of ["sources", "built"] as const) {
        checkDeadline();
        const t = names.has(`${kind}_${layout}`)
          ? await this.table(`${kind}_${layout}`, "read")
          : undefined;
        if (!t) continue;
        checkDeadline();
        for (const v of await t.listVersions()) {
          checkDeadline();
          at = Math.max(at, new Date(v.timestamp).getTime());
        }
        checkDeadline();
        const rows = (await t
          .query()
          .select(kind === "built" ? ["tree", "head", "at"] : ["tree"])
          .toArray()) as Record<string, unknown>[];
        for (const o of rows) {
          checkDeadline();
          const e = entry(o.tree as string);
          if (kind === "built") e.builtFrom = { head: o.head as string, at: o.at as string };
          else e.documents += 1;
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
    await this.deleteFrom(this.layout.builtName, `tree = ${sqlString(tree)}`);
  }

  async recordBuiltFrom(tree: string, built: BuiltFrom): Promise<void> {
    await this.mergeInto(this.layout.builtName, [{ tree, head: built.head, at: built.at }]);
  }

  async builtFrom(tree: string): Promise<BuiltFrom | undefined> {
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
    if (!(await this.table(this.layout.rowsName, "read"))) return false;
    const t = await this.table(this.layout.sourcesName, "read");
    if (!t) return false;
    const where = [
      `tree = ${sqlString(tree)}`,
      `origin != ${sqlString(origin)}`,
      ...(heardBy === undefined
        ? []
        : [
            `contains(meta, ${sqlString(HEARD)})`,
            `NOT ends_with(meta, ${sqlString(heardMark(heardBy))})`,
          ]),
    ].join(" AND ");
    // Read before the rows: a write between the two is then asked about again.
    const version = this.remote && (await t.version());
    checkDeadline();
    const known = this.others.get(where);
    if (known && known.version === version) return known.answer;
    const answer = (await t.query().where(where).select(["origin"]).limit(1).toArray()).length > 0;
    if (version !== undefined) this.others.set(where, { version, answer });
    return answer;
  }

  async sourcesByPaths(tree: string, paths: string[]): Promise<SourceRow[]> {
    if (!paths.length) return [];
    return this.readSources(`tree = ${sqlString(tree)} AND path IN (${sqlList(paths)})`);
  }

  async *sourcePaths(tree: string, origin: string): AsyncIterable<string[]> {
    if (!(await this.stagingRead(() => this.table(this.layout.rowsName, "read")))) return;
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

  private async readSources(where: string): Promise<SourceRow[]> {
    // Without a rows table its sources describe nothing that exists.
    if (!(await this.table(this.layout.rowsName, "read"))) return [];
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
    await this.mergeInto(this.layout.sourcesName, rows as unknown as Record<string, unknown>[]);
  }

  async removeSources(tree: string, paths: string[]): Promise<void> {
    if (paths.length === 0) return;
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
    const found = await this.select(
      "vectors",
      `embedder = ${sqlString(embedder)} AND sha256 IN (${sqlList(shas)})`,
    );
    return found
      .filter((o) => wanted.has(`${o.sha256 as string}\0${o.view as string}`))
      .map((o) => ({
        sha256: o.sha256 as string,
        view: o.view as string,
        vec: Float32Array.from(
          (o.vec as { toArray(): ArrayLike<number> }).toArray() as ArrayLike<number>,
        ),
      }));
  }

  async cacheVectors(embedder: string, vectors: CachedVector[]): Promise<void> {
    await this.mergeInto(
      "vectors",
      vectors.map((v) => ({ sha256: v.sha256, view: v.view, embedder, vec: Array.from(v.vec) })),
    );
  }

  /** Ledger rows of a job, of these sequences, or of one collection in any of the states. */
  async ingestRows(
    filter?: string | number[] | { collection: string; states: string[]; ids?: string[] },
  ) {
    if (Array.isArray(filter) && !filter.length) return [];
    const where =
      typeof filter === "string"
        ? `job = ${sqlString(filter)}`
        : Array.isArray(filter)
          ? `sequence IN (${filter.join(", ")})`
          : filter
            ? `collection = ${sqlString(filter.collection)} AND state IN (${sqlList(filter.states)})${
                filter.ids ? ` AND id IN (${sqlList(filter.ids)})` : ""
              }`
            : "true";
    return this.stagingRead(() => this.select("ingest", where));
  }

  /** The queue as a whole, without reading what its items hold. */
  async ingestBacklog() {
    const states: Record<string, number> = {};
    let oldest: number | undefined;
    let stagedBytes = 0;
    const table = await this.table("ingest", "read");
    if (table) {
      const rows = table.query().select(["state", "createdAt", "stagedBytes"]);
      for await (const batch of rows) {
        for (const row of batch) {
          states[row.state] = (states[row.state] ?? 0) + 1;
          stagedBytes += row.stagedBytes;
          if (["queued", "converting", "embedded"].includes(row.state))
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

  async supersededIngest(items: { collection: string; id: string; sequence: number }[]) {
    return this.stagingRead(async () => {
      const stale = new Set<number>();
      if (!items.length) return stale;
      const table = await this.table("ingest", "read");
      if (!table) return stale;
      const where = items
        .map(
          ({ collection, id, sequence }) =>
            `(collection = ${sqlString(collection)} AND id = ${sqlString(id)} AND sequence > ${sequence} AND state != 'cancelled')`,
        )
        .join(" OR ");
      for await (const batch of table
        .query()
        .where(where)
        .select(["collection", "id", "sequence"])) {
        for (const row of batch) {
          for (const item of items) {
            if (
              item.collection === row.collection &&
              item.id === row.id &&
              item.sequence < row.sequence
            )
              stale.add(item.sequence);
          }
        }
      }
      return stale;
    });
  }

  putIngest(records: Record<string, unknown>[]) {
    return this.mergeInto("ingest", records);
  }

  async jobs(embedder: string, keys: { sha256: string; view: string }[]): Promise<JobRecord[]> {
    if (keys.length === 0) return [];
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
    const pairs = keys.map(
      (k) => `(sha256 = ${sqlString(k.sha256)} AND view = ${sqlString(k.view)})`,
    );
    await this.deleteFrom("jobs", `embedder = ${sqlString(embedder)} AND (${pairs.join(" OR ")})`);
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
    await this.guard("modify");
    const rows = await this.table(this.layout.rowsName, "read");
    if (rows && (await rows.countRows()) > 0) {
      const have = new Set((await rows.listIndices()).flatMap((i) => i.columns));
      if (!have.has("_searchText"))
        await rows.createIndex("_searchText", {
          config: await fullTextIndex(rows, this.m.lancedb),
        });
      for (const column of await this.vectorsDue(rows))
        await rows.createIndex(column, { config: this.vectorIndex(), replace: true });
    }
    for (const name of [
      this.layout.rowsName,
      this.layout.sourcesName,
      "vectors",
      "jobs",
      this.layout.builtName,
    ]) {
      const t = await this.table(name, "read");
      if (t) await compact(t);
    }
  }

  async erase(o: { removed?: boolean; now?: boolean }): Promise<void> {
    if (this.remote) return;
    for (const name of [this.layout.rowsName, this.layout.sourcesName]) {
      const t = await this.table(name, "read");
      if (t) await this.eraseFrom(t, name, o);
    }
  }

  /** LanceDB leaves a deleted row in its data file until many of that file's rows are deleted. */
  private async eraseFrom(
    t: Lance.Table,
    name: string,
    o: { removed?: boolean; now?: boolean },
  ): Promise<void> {
    const old = o.now ? Date.now() + 1_000 : Date.now() - KEEP_VERSIONS_MS;
    const filesIn = async (part: string) => {
      const folder = join(this.dir, `${name}.lance`, part);
      const files = await readdir(folder).catch(() => []);
      return Promise.all(
        files.map(async (file) => ({
          file,
          at: await stat(join(folder, file)).then(
            (s) => s.mtimeMs,
            () => Number.POSITIVE_INFINITY,
          ),
        })),
      );
    };
    let stale = o.removed === true || o.now === true;
    const versions = await filesIn("_versions");
    if (versions.length > 1 && versions.some(({ at }) => at < old)) {
      const before = await filesIn("data");
      await compact(t, false, old);
      const after = new Set((await filesIn("data")).map(({ file }) => file));
      if (before.some(({ file }) => !after.has(file))) stale = true;
    }

    // A deletion file is named after the fragment whose rows it marks as deleted.
    const marked = await filesIn("_deletions");
    const due = marked.filter(({ at }) => o.removed || at < old);
    const fragments = new Set(due.map(({ file }) => file.split("-")[0]!));
    for (const fragment of fragments) {
      if (!/^\d+$/.test(fragment)) continue;
      // The high half of a row id is its fragment. Updating every row writes them to a new file.
      const [from, to] = [BigInt(fragment) << 32n, (BigInt(fragment) + 1n) << 32n];
      const where = `_rowid >= ${from} AND _rowid < ${to}`;
      if ((await t.update({ where, valuesSql: { tree: "tree" } })).rowsUpdated > 0) stale = true;
    }
    if (!stale) return;
    // The indexes hold the deleted words and paths too. A later write indexes an emptied table.
    const { Index } = this.m.lancedb;
    // A rebuild adopts the current full-text settings: the index is built from the table's record.
    if (o.now && name === this.layout.rowsName) {
      const field = (await t.schema()).fields.find((f) => f.name === "_searchText");
      const record = JSON.stringify(FULL_TEXT);
      if (field?.metadata.get(FULL_TEXT_KEY) !== record)
        await t.updateFieldMetadata([
          { path: "_searchText", metadata: { [FULL_TEXT_KEY]: record } },
        ]);
    }
    if ((await t.countRows()) === 0) {
      for (const index of await t.listIndices()) await t.dropIndex(index.name);
      return compact(t, false, o.now ? Date.now() + 1_000 : old);
    }
    for (const column of this.scalarColumns(name)) {
      await t.createIndex(column, { config: Index.btree(), replace: true });
    }
    if (name === this.layout.rowsName) {
      await t.createIndex("_searchText", {
        config: await fullTextIndex(t, this.m.lancedb),
        replace: true,
      });
      for (const { column } of this.layout.spaces)
        if ((await t.listIndices()).some((i) => i.columns.includes(column)))
          await t.createIndex(column, { config: this.vectorIndex(), replace: true });
    }
    await compact(t, false, o.now ? Date.now() + 1_000 : old);
  }

  async reset(o: { keepVectors: boolean }): Promise<void> {
    if (!this.remote) await this.guard("modify");
    const names = [
      this.layout.rowsName,
      this.layout.sourcesName,
      this.layout.builtName,
      EMBEDDER_TABLE,
      ...(o.keepVectors ? [] : ["vectors", "jobs"]),
    ];
    if (this.remote)
      return this.batch(async () => {
        for (const name of names) await this.deleteFrom(name, "true");
      });
    for (const name of names) {
      this.tables.get(name)?.close();
      this.tables.delete(name);
      const folder = join(this.dir, `${name}.lance`);
      if (
        await stat(folder).then(
          () => true,
          () => false,
        )
      ) {
        await (await this.connection()).dropTable(name).catch(() => undefined);
        await rm(folder, { recursive: true, force: true });
      }
    }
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
    const { rowsName, sourcesName, builtName } = this.layout;
    const together = [rowsName, sourcesName, builtName];
    const drop = new Set<string>();
    for (const name of [FORMAT_TABLE, ...together, EMBEDDER_TABLE, "vectors", "jobs", "ingest"]) {
      if (!present.includes(name) || drop.has(name) || !(await this.isDamaged(name))) continue;
      if (name === FORMAT_TABLE) for (const every of present) drop.add(every);
      else if (together.includes(name)) for (const one of together) drop.add(one);
      else drop.add(name);
    }
    if (drop.size === 0) return;
    for (const name of drop) {
      this.tables.get(name)?.close();
      this.tables.delete(name);
      await rm(join(this.dir, `${name}.lance`), { recursive: true, force: true });
    }
    this.db = undefined;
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
    return this.batch(() =>
      resetOriginPaths(
        this,
        tree,
        origin,
        this.paths(this.layout.rowsName, scope),
        async (paths) => {
          const keep = new Set<string>();
          const where = `${scope} AND origin != ${sqlString(origin)} AND path IN (${sqlList(paths)})`;
          for await (const page of this.paths(this.layout.sourcesName, where)) {
            for (const path of page) keep.add(path);
          }
          return keep;
        },
        () => this.clearBuild(tree, o),
      ),
    );
  }

  async resetTree(tree: string, o: { keepVectors: boolean }): Promise<void> {
    return this.batch(async () => {
      const where = `tree = ${sqlString(tree)}`;
      for (const name of [this.layout.rowsName, this.layout.sourcesName]) {
        await this.deleteFrom(name, where);
      }
      await this.clearBuild(tree, o);
    });
  }

  private async clearBuild(tree: string, o: { keepVectors: boolean }): Promise<void> {
    await this.clearBuiltFrom(tree);
    if (!o.keepVectors) {
      await this.deleteFrom("vectors", "sha256 IS NOT NULL");
      await this.deleteFrom("jobs", "sha256 IS NOT NULL");
    }
  }

  /** Closes the open tables and the connection. */
  close(): void {
    this.remote?.close();
    for (const opened of [...this.tables.values(), this.db]) {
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
