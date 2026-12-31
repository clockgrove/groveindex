/**
 * The ledger of one index folder: a SQLite file that every program on the folder shares. It holds
 * the documents waiting to be indexed, their jobs, the vendor jobs already paid for and the save
 * counter: names, numbers and fields. It never holds text, media, vectors or a message that could
 * quote a document.
 */
import { randomInt } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { GroveIndexError } from "./errors.ts";
import { RESTORED } from "./index-format.ts";
import { type Held, shareFolder } from "./ledger-lock.ts";
import type { Removal } from "./removal.ts";
import type { FieldValue, JobRecord } from "./store.ts";
import { spent } from "./telemetry.ts";

/** The tables a copy of the ledger carries. A change file needs each to have a primary key. */
export const COPIED = {
  counter: "name TEXT PRIMARY KEY, value INTEGER NOT NULL",
  documents:
    "seq INTEGER PRIMARY KEY, job TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, tries INTEGER NOT NULL, fields TEXT, file TEXT, error TEXT, details TEXT",
  jobs: "job TEXT PRIMARY KEY, collection TEXT NOT NULL, control TEXT, created INTEGER NOT NULL, details TEXT",
  vendor_jobs:
    "embedder TEXT NOT NULL, sha256 TEXT NOT NULL, view TEXT NOT NULL, job TEXT NOT NULL, segments TEXT, PRIMARY KEY (embedder, sha256, view)",
  /**
   * What removed documents still leave in the index's files and caches. The record says how far
   * its erasure has come, and the row goes only once it is done everywhere.
   */
  erasures: "id TEXT PRIMARY KEY, record TEXT NOT NULL",
  /** The media a queue file's documents are read from: files of their own beside it. */
  parts: "file TEXT NOT NULL, part TEXT NOT NULL, PRIMARY KEY (file, part)",
} as const;

/**
 * The copied tables of every ledger this release reads: its own, and those that the next release
 * will make. They change only with the format of the index, in two releases as that does.
 */
export const LEDGERS_READ: readonly Readonly<Record<string, string>>[] = [COPIED];

/** How far the work of the ledger was settled at one moment. */
export interface Mark {
  last: number;
  resets: number;
  waiting: number[];
  wordsOnly?: number[];
}

/** This folder's own book-keeping, which no copy carries. */
export const LOCAL = {
  /** The changes of each transaction since the folder had a copy, until they are published. */
  outbox: "n INTEGER PRIMARY KEY AUTOINCREMENT, changes BLOB NOT NULL",
  /** The marks of the last swap known to have landed and of the one being sent. */
  marks: "name TEXT PRIMARY KEY, mark TEXT NOT NULL",
  /** Files of the copy that nothing names any more. */
  deletes: "name TEXT PRIMARY KEY",
  /** This folder's own mark, which a folder restored from its copy does not get. */
  home: "mark TEXT NOT NULL",
  /**
   * Files that this folder had as a follower and that its index did not name when it became the
   * writer, and when that was. Searches from before may read them for a while.
   */
  kept: "path TEXT PRIMARY KEY, since INTEGER NOT NULL",
  /** Parts sent to the copy ahead of the job that names them, and whether each is there. */
  ahead: "name TEXT PRIMARY KEY, done INTEGER NOT NULL",
  /** The erasures written since a publish cut the ledger, and whether one was rewritten or done. */
  erasing: "n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, went INTEGER NOT NULL",
  /** Work that is done here and not yet in the copy, with the outbox number that carries each. */
  unpublished: "seq INTEGER PRIMARY KEY, n INTEGER NOT NULL, removal INTEGER NOT NULL",
  /** The waiting saves that a caller's program is preparing, and which program. */
  claims: "seq INTEGER PRIMARY KEY, holder TEXT NOT NULL",
  /** How often a reset or a rebuild has dropped tables of this folder. */
  resets: "name TEXT PRIMARY KEY, value INTEGER NOT NULL",
} as const;

const of = (field: keyof Removal) => `json_extract(record, '$.${field}')`;
/** What an erasure waits for: 2 may wait for a rebuild, 1 holds only earlier versions and wrote nothing yet. */
const WAITS = `(CASE WHEN ${of("rebuilding")} IS NOT NULL THEN 2
  WHEN ${of("replaced")} AND ${of("rewrittenAt")} = 0 THEN 1 ELSE 0 END)`;
/** When it was made or its files were written again, whichever is later. */
const LAST = `max(${of("at")}, ${of("rewrittenAt")})`;

/** What a job that changes the folder's embedders records of itself. */
const REINDEX = "(details ->> '$.reindex')";

// A previous release counts published rows by state alone. Keep that count through a
// rollback, and distinguish the intermediate state in the ledger's per-write details.
const owed = (prefix = "") =>
  `(${prefix}state = 'done' AND (${prefix}details ->> '$.wordsOnly') IS 1)`;
const OWED = owed();
const STATE = `CASE WHEN ${OWED} THEN 'wordsOnly' ELSE state END`;
const pending = (prefix = "") => `(${prefix}state = 'waiting' OR ${owed(prefix)})`;
const PENDING = pending();
// A terminal vector pass leaves the document searchable without leaving runnable work.
const UNFINISHED = "(state IN ('failed', 'cancelled') AND (details ->> '$.wordsOnly') IS 1)";
const WORDS_ONLY = `(${OWED} OR ${UNFINISHED})`;
const INDEXES = [
  `erasures_next ON erasures(${WAITS}, ${LAST})`,
  `erasures_since ON erasures(${of("at")}) WHERE ${of("replaced")} IS NULL`,
  "documents_waiting ON documents(collection, id) WHERE state = 'waiting'",
  "documents_order ON documents(seq) WHERE state = 'waiting'",
  `documents_owed ON documents(collection, seq) WHERE ${OWED}`,
  `documents_pending ON documents(collection, id) WHERE ${PENDING}`,
  `documents_pending_order ON documents(seq) WHERE ${PENDING}`,
  `documents_pending_file ON documents(file) WHERE ${PENDING}`,
  `documents_words_only ON documents(collection, id) WHERE ${WORDS_ONLY}`,
  "documents_job ON documents(job, state)",
  "documents_failed ON documents(seq) WHERE state = 'failed'",
  // Each answered save is a job, and every commit looks for those that are old enough to go.
  "jobs_created ON jobs(created)",
  `jobs_reindex ON jobs(created) WHERE ${REINDEX} IS NOT NULL`,
];

/** Reads what `completed` notes, also in a copy. */
export const ERASED = "SELECT value FROM counter WHERE name = 'erased'";

/** The queue files that waiting work names, and the parts of those. */
export const WAITING_FILES = `SELECT file FROM documents WHERE ${PENDING} AND file IS NOT NULL
  UNION SELECT part FROM parts WHERE file IN
    (SELECT file FROM documents WHERE ${PENDING} AND file IS NOT NULL)`;

/** The details of a save that made a document which the index did not hold. */
const MADE = '{"made":true}';
/** A write that tells that the index did not hold its document, before it or after it. */
const ABSENT = `state = 'done' AND ((details ->> '$.made') IS 1 OR (kind = 'remove' AND details IS NULL))`;

/** How long a transaction waits for another program's. Each is a few statements, with no `await`. */
const BUSY_MS = 10_000;

/**
 * A commit is on disk before it is answered, a deleted row leaves no bytes behind, and the file
 * beside the ledger shrinks after a checkpoint. On macOS only a full sync reaches the disk.
 */
const SETTINGS: Record<string, string | number> = {
  journal_mode: "wal",
  synchronous: 2,
  secure_delete: 1,
  journal_size_limit: 0,
  ...(process.platform === "darwin" && { fullfsync: 1, checkpoint_fullfsync: 1 }),
};

const SETTLED = ["done", "failed", "cancelled", "replaced"] as const;
type Settled = (typeof SETTLED)[number];
export type State = Settled | "waiting" | "wordsOnly";

/**
 * One document's work. A put or a removal replaces the waiting work of its id. A patch or a
 * removal is made at once, also while a save of its document waits.
 */
export interface Work {
  id: string;
  kind: "put" | "patch" | "remove";
  fields?: Record<string, FieldValue>;
  /** What the work needs beside its queue file, such as its origin and version, held while it waits. */
  details?: unknown;
  /** A removal of the indexed document alone: the waiting save of its id stays. */
  beside?: true;
}

export interface Waiting extends Work {
  seq: number;
  job: string;
  collection: string;
  tries: number;
  /** The queue file that holds the document as it was sent. */
  file?: string;
}

/** Why a document's work failed: a code and details that quote nothing of the document. */
export interface Failure {
  code: string;
  details?: Record<string, unknown>;
}

/** The work a call settled, and the queue files that no waiting work names any more. */
export interface Change {
  seqs: number[];
  files: string[];
}

/** What `queue` answers: `known` when the job was queued before, with the numbers it got then. */
export interface Queued extends Change {
  known: boolean;
}

export interface JobCounts extends Record<State | "total", number> {
  job: string;
  collection: string;
  control?: "paused" | "cancelled";
  created: number;
  details?: unknown;
  /** The failed documents, in order. */
  errors: { id: string; error: Failure }[];
}

type Key = Pick<JobRecord, "sha256" | "view">;
type Row = Record<string, unknown>;
/** A transaction's work is a plain function: one that returns a promise is a type error. */
type Sync<T> = T extends PromiseLike<unknown> ? never : T;

const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
const parsed = (text: unknown) => (text == null ? undefined : JSON.parse(String(text)));
const IN = "(SELECT value FROM json_each(?))";

const SQLITE_BUSY = 5;
/** SQLITE_CORRUPT and SQLITE_NOTADB. */
const UNREADABLE = [11, 26];
const isBusy = (error: unknown) => (error as { errcode?: number }).errcode === SQLITE_BUSY;
/** `store_locked` for a transaction that another program's outlasted, else the error itself. */
const locked = (error: unknown) =>
  isBusy(error)
    ? new GroveIndexError("store_locked", "Another program is writing the ledger.", {
        cause: error,
      })
    : error;

const PAUSE = new Int32Array(new SharedArrayBuffer(4));
/** SQLite does not wait for another program when it changes the journal mode, so this does. */
function patiently(work: () => void) {
  const end = performance.now() + BUSY_MS;
  for (;;) {
    try {
      return work();
    } catch (error) {
      if (!isBusy(error) || performance.now() >= end) throw error;
      Atomics.wait(PAUSE, 0, 0, 5);
    }
  }
}

/**
 * The facts that name the documents tables beside the one that counts: the one a reindex fills, and
 * the one it left, until that is dropped. They are no table of earlier embedders that a rebuild left.
 */
export const BESIDE = "beside:";

/** A job's details without these ids, as keys or as values. */
function without(value: unknown, ids: Set<string>): unknown {
  if (typeof value === "string") return ids.has(value) ? "" : value;
  if (Array.isArray(value)) return value.map((item) => without(item, ids));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]) =>
      ids.has(key) ? [] : [[key, without(item, ids)]],
    ),
  );
}

export class Ledger {
  private readonly db: DatabaseSync;
  private open = false;

  /** Work marked done in the open transaction, and whether each is a removal. */
  private settledNow: [seq: number, removal: number][] = [];

  private readonly shared?: Held;

  /**
   * Opens the ledger of the folder `dir`, making it when there is none. With `owned`, the caller holds
   * the folder alone.
   */
  constructor(dir: string, { owned = false } = {}) {
    if (!owned) {
      this.shared = shareFolder(dir, BUSY_MS);
      this.restored = join(dir, RESTORED);
    }
    try {
      this.db = new DatabaseSync(join(dir, "ledger.db"), { timeout: BUSY_MS });
    } catch (error) {
      this.shared?.release();
      throw error;
    }
    try {
      for (const [name, value] of Object.entries(SETTINGS)) {
        patiently(() => this.db.exec(`PRAGMA ${name} = ${value}`));
        if (this.get(`PRAGMA ${name}`)?.[name] !== value)
          throw new GroveIndexError(
            "store_settings_invalid",
            `The ledger in ${dir} did not take ${name} = ${value}.`,
            { hint: "Put the index folder on a file system that takes this SQLite setting." },
          );
      }
      for (const [name, columns] of Object.entries({ ...COPIED, ...LOCAL }))
        this.db.exec(`CREATE TABLE IF NOT EXISTS ${name}(${columns})`);
      for (const index of INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${index}`);
    } catch (error) {
      this.close();
      if (UNREADABLE.includes((error as { errcode?: number }).errcode ?? 0))
        throw new GroveIndexError("store_corrupt", `The ledger of the index is damaged: ${dir}`, {
          hint: "Nothing was changed. Where the index has a copy in a bucket, go back to it with a new, empty folder: give that to `gidx serve --saved-in-copy`, or to `gidx adopt` for a copy that follows in the background. Else restore a backup.",
          details: { path: dir },
          cause: error,
        });
      throw locked(error);
    }
  }

  close() {
    this.db.close();
    this.shared?.release();
  }

  /** The note of a restore that replaces this folder: nothing is written beside it. */
  private readonly restored?: string;
  /**
   * Set by the program that is restoring, for the marks it writes itself. It refuses its own saves
   * inside their transaction.
   */
  restoring = false;

  private all(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).all(...values) as Row[];
  }

  private get(sql: string, ...values: SQLInputValue[]) {
    return this.db.prepare(sql).get(...values) as Row | undefined;
  }

  /**
   * Runs `work` as one transaction; inside another it joins that one. Where the folder has a copy,
   * the changes to the copied tables go to the outbox in the same transaction.
   */
  write<T>(work: () => Sync<T>): T {
    if (this.open) return work();
    this.settledNow = [];
    const began = performance.now();
    const sessions = Object.keys(COPIED).map((table) => this.db.createSession({ table }));
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.open = true;
      // Asked inside the transaction: the restore looks at the ledger in one of its own.
      if (this.restored && !this.restoring && existsSync(this.restored))
        throw new GroveIndexError("unavailable", "The index is going back to a snapshot.", {
          hint: "Send it again once the server has started again. A command needs the server's --copy.",
        });
      const result = work();
      const changes = Buffer.concat(sessions.map((session) => session.changeset()));
      if (changes.length && this.copied()) {
        const n = this.db.prepare("INSERT INTO outbox(changes) VALUES (?)").run(changes);
        for (const [seq, removal] of this.settledNow)
          this.all(
            "INSERT OR REPLACE INTO unpublished VALUES (?, ?, ?)",
            seq,
            n.lastInsertRowid,
            removal,
          );
      }
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw locked(error);
    } finally {
      this.open = false;
      for (const session of sessions) session.close();
      spent("ledger", began);
    }
  }

  /** The last number given to a document. It only goes up, also after `forget`. */
  last(): number {
    return Number(this.get("SELECT value FROM counter WHERE name = 'seq'")?.value ?? 0);
  }

  /**
   * Raises the counter to `seq`, the highest number the index holds, and never lowers it. A new
   * ledger beside an index that has documents needs it, or their next saves would count as older.
   */
  atLeast(seq: number) {
    this.write(() =>
      this.all(
        `INSERT INTO counter VALUES ('seq', ?1)
         ON CONFLICT (name) DO UPDATE SET value = max(value, ?1)`,
        seq,
      ),
    );
  }

  /** Takes the next number, for a write that is not queued. */
  next(): number {
    return this.write(() => {
      const seq = this.last() + 1;
      this.atLeast(seq);
      return seq;
    });
  }

  /** The number of the last write that removed a document without putting one in its place. */
  lastRemoval(): number {
    return Number(this.get("SELECT value FROM counter WHERE name = 'removed'")?.value ?? 0);
  }

  /** Records that the write `seq` removes a document. */
  removal(seq: number) {
    this.write(() => {
      this.raise("removed", seq);
      this.marksRemoval();
    });
  }

  /** A direct build overtakes every job already queued. A step overtakes only earlier jobs. */
  sourceWrite(collection: string, seq?: number) {
    this.write(() => this.raise(`source:${collection}`, seq ?? this.last() + 1));
  }

  /** A job's numbers are consecutive, but its last document may have committed first. */
  overtaken(collection: string, job: string): boolean {
    const latest = this.get("SELECT value FROM counter WHERE name = ?", `source:${collection}`);
    return (
      !!latest &&
      !this.get(
        "SELECT 1 FROM documents WHERE job = ? AND seq >= ? LIMIT 1",
        job,
        Number(latest.value),
      )
    );
  }

  private raise(name: "removed" | "untold" | `source:${string}`, seq: number) {
    this.all(
      `INSERT INTO counter VALUES (?1, ?2)
       ON CONFLICT (name) DO UPDATE SET value = max(value, ?2)`,
      name,
      seq,
    );
  }

  /** A number drawn anew: two states of an index that have the same one had no removal between them. */
  private marksRemoval() {
    this.all("INSERT OR REPLACE INTO counter VALUES ('removal', ?)", randomInt(2 ** 47));
  }

  /** The number that every removal draws anew. */
  removalMark(): number {
    return Number(this.get("SELECT value FROM counter WHERE name = 'removal'")?.value ?? 0);
  }

  /**
   * The highest number of a write of which the ledger cannot tell whether it made a document that
   * the index did not hold: one outside the queue, or one whose row it has forgotten.
   */
  untold(): number {
    return Number(this.get("SELECT value FROM counter WHERE name = 'untold'")?.value ?? 0);
  }

  /** Records that the write `seq`, which has no row, saves documents. */
  unqueued(seq: number) {
    this.write(() => this.raise("untold", seq));
  }

  /**
   * The last erasure of removed documents that is complete here, as the time it was noted at. It
   * only goes up, and a copy carries it, so a state of the index that has another can hold more.
   */
  erased(): number {
    return Number(this.get(ERASED)?.value ?? 0);
  }

  /** Notes that an erasure of removed documents is complete. */
  completed() {
    this.write(() =>
      this.all(
        `INSERT INTO counter VALUES ('erased', ?1)
         ON CONFLICT (name) DO UPDATE SET value = max(value + 1, ?1)`,
        Date.now(),
      ),
    );
  }

  /** The folder's facts whose names begin so, such as the tables it has. A copy carries them. */
  facts(prefix: string): string[] {
    return this.all(
      "SELECT name FROM counter WHERE substr(name, 1, ?) = ? ORDER BY name",
      prefix.length,
      prefix,
    ).map(({ name }) => String(name).slice(prefix.length));
  }

  /** States a fact of the folder, or with `false` that it no longer holds. */
  fact(name: string, holds = true) {
    this.write(() =>
      holds
        ? this.all("INSERT OR IGNORE INTO counter VALUES (?, 1)", name)
        : this.all("DELETE FROM counter WHERE name = ?", name),
    );
  }

  /** What is still to erase, in the order it was recorded. */
  erasures<T>(): T[] {
    return this.all("SELECT record FROM erasures ORDER BY rowid").map(({ record }) =>
      parsed(record),
    );
  }

  /**
   * The erasures of which one is due when any is: the oldest of each kind of waiting, and every one
   * that a rebuild may hold back. Read without the lists that a record holds.
   */
  nextErasures(): Pick<Removal, "at" | "rewrittenAt" | "replaced" | "rebuilding">[] {
    const fields = (["at", "rewrittenAt", "replaced", "rebuilding"] as const)
      .map((field) => `${of(field)} AS ${field}`)
      .join(", ");
    const oldest = `SELECT ${fields} FROM erasures WHERE ${WAITS} = ? ORDER BY ${LAST}`;
    return [
      ...[0, 1].flatMap((waits) => this.all(`${oldest} LIMIT 1`, waits)),
      ...this.all(oldest, 2),
    ].map(({ at, rewrittenAt, replaced, rebuilding }) => ({
      at: Number(at),
      rewrittenAt: Number(rewrittenAt),
      ...(replaced ? { replaced: true as const } : {}),
      ...(rebuilding !== null && { rebuilding: String(rebuilding) }),
    }));
  }

  /** When the oldest removal that is still to erase was made. The earlier version of a document that was saved again is not one. */
  oldestRemoval(): number | undefined {
    const row = this.get(
      `SELECT ${of("at")} AS at FROM erasures WHERE ${of("replaced")} IS NULL ORDER BY ${of("at")} LIMIT 1`,
    );
    return row && Number(row.at);
  }

  /** Records what an erasure has to do, or with no record that it is done. */
  erasure(id: string, record?: Removal) {
    this.write(() => {
      if (record === undefined) this.all("DELETE FROM erasures WHERE id = ?", id);
      else
        this.all(
          `INSERT INTO erasures VALUES (?1, ?2) ON CONFLICT (id) DO UPDATE SET record = ?2`,
          id,
          JSON.stringify(record),
        );
      if (this.copied())
        this.all(
          "INSERT OR REPLACE INTO erasing(id, went) VALUES (?, ?)",
          id,
          Number(!record || record.rewrittenAt > 0),
        );
    });
  }

  /** The number of the last write of an erasure, which a publish notes when it cuts the ledger. */
  lastErasing(): number {
    return Number(this.get("SELECT ifnull(max(n), 0) AS n FROM erasing")?.n);
  }

  /**
   * The erasures recorded or added to after the write `n`, as they are now. Nothing when one was
   * rewritten or done since: its record then no longer says all that a ledger from before needs.
   */
  erasuresSince(n: number): Removal[] | undefined {
    if (this.get("SELECT 1 FROM erasing WHERE n > ? AND went = 1", n)) return undefined;
    return this.all(
      "SELECT record FROM erasing JOIN erasures USING (id) WHERE n > ? ORDER BY n",
      n,
    ).map(({ record }) => parsed(record));
  }

  /** Forgets the writes of erasures up to `n`: the copy's ledger has them. */
  dropErasing(n: number) {
    this.write(() => this.all("DELETE FROM erasing WHERE n <= ?", n));
  }

  /** The state of each of these numbers that the ledger still holds. */
  states(seqs: number[]): Map<number, State> {
    const rows = this.all(
      `SELECT seq, ${STATE} AS state FROM documents WHERE seq IN ${IN}`,
      JSON.stringify(seqs),
    );
    return new Map(rows.map(({ seq, state }) => [Number(seq), state as State]));
  }

  /**
   * Queues one request's documents as a job and numbers them in order. A put or a removal replaces
   * the waiting saves and patches of its id, unless the removal is `beside` them; a waiting removal
   * stays, and the put follows it. A known job is a request sent again: nothing changes, and the
   * answer has its numbers.
   */
  queue(request: {
    job: string;
    collection: string;
    documents: Work[];
    /** The request's queue file. */
    file?: string;
    /** The files that hold the media of the queue file's documents. */
    parts?: string[];
    details?: unknown;
  }): Queued {
    const { job, collection, documents, file } = request;
    if (![job, collection, ...documents.map(({ id }) => id)].every((name) => name.isWellFormed()))
      throw new RangeError("Invalid ledger identifier");
    return this.write(() => {
      const known = this.get("SELECT collection FROM jobs WHERE job = ?", job);
      if (known) {
        if (known.collection !== collection)
          throw new GroveIndexError("conflict", `The job ${job} is of another collection.`);
        const rows = this.all("SELECT seq FROM documents WHERE job = ? ORDER BY seq", job);
        return { seqs: rows.map((row) => Number(row.seq)), files: [], known: true };
      }
      this.all(
        "INSERT INTO jobs VALUES (?, ?, NULL, ?, ?)",
        job,
        collection,
        Date.now(),
        json(request.details),
      );
      // From the larger of the counter and the highest number in use, so a copy cannot go back.
      const count = this.get(
        `INSERT INTO counter VALUES ('seq', (SELECT ifnull(max(seq), 0) FROM documents) + ?1)
         ON CONFLICT (name) DO UPDATE
         SET value = max(value, (SELECT ifnull(max(seq), 0) FROM documents)) + ?1 RETURNING value`,
        documents.length,
      );
      let seq = Number(count?.value) - documents.length;
      const first = seq + 1;
      const replaced: number[] = [];
      const removed: number[] = [];
      for (const { id, kind, fields, details, beside } of documents) {
        let incomplete = false;
        if (kind !== "patch") {
          this.all(
            `UPDATE documents SET details = details ->> '$.failure' WHERE ${WORDS_ONLY} AND ${UNFINISHED} AND collection = ? AND id = ?`,
            collection,
            id,
          );
          const older = this.all(
            `SELECT seq, ${STATE} AS state FROM documents WHERE collection = ? AND id = ? AND ${PENDING}
             AND kind <> 'remove' AND (? = 0 OR ${OWED})`,
            collection,
            id,
            Number(!!beside),
          );
          incomplete = kind === "put" && older.some((row) => row.state === "wordsOnly");
          (kind === "put" ? replaced : removed).push(...older.map((row) => Number(row.seq)));
        }
        this.all(
          "INSERT INTO documents VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?, ?, NULL, ?)",
          ++seq,
          job,
          collection,
          id,
          kind,
          json(fields),
          file ?? null,
          json(incomplete ? { ...(details as object), incomplete } : details),
        );
      }
      if (file !== undefined)
        for (const part of new Set(request.parts))
          this.all("INSERT OR IGNORE INTO parts VALUES (?, ?)", file, part);
      const { files } = this.settle("replaced", [...replaced, ...removed]);
      this.outdated(replaced);
      this.outdated(removed, false);
      return { seqs: documents.map((_, i) => first + i), files, known: false };
    });
  }

  /** Waiting work in order, with its fields: all of it, or one collection's. */
  waiting(collection?: string): Waiting[] {
    return this.all(
      "SELECT * FROM documents WHERE state = 'waiting' AND collection = ifnull(?, collection) ORDER BY seq",
      collection ?? null,
    ).map(decode);
  }

  /** The same of these documents alone, whatever else waits. */
  waitingOf(collection: string, ids: string[]): Waiting[] {
    return this.all(
      `SELECT * FROM documents WHERE state = 'waiting' AND collection = ? AND id IN ${IN}`,
      collection,
      JSON.stringify(ids),
    )
      .map(decode)
      .sort((a, b) => a.seq - b.seq);
  }

  /**
   * The next batch, in order, of the jobs that are not paused. A save waits for the earlier
   * waiting work of its id, and for a patch or removal that was queued while it waited: it is
   * made with that patch. A patch or a removal waits only for an earlier patch: not for a
   * save, and not for a removal, which may be a paused job's. `skip` names work the caller leaves
   * waiting, such as work it lacks a key for; `only` names the work it wants, and `collection`
   * the one it serves. A save that another `holder` has claimed is left to that one.
   * A caller committing patches together can take a later patch if every earlier one is
   * eligible too. In sequence order the limit can never cut off a prerequisite.
   */
  take(
    limit: number,
    o: {
      skip?: number[];
      collection?: string;
      only?: number[];
      holder?: string;
      together?: boolean;
    } = {},
  ): Waiting[] {
    return this.all(
      `WITH eligible AS NOT MATERIALIZED (SELECT * FROM documents d WHERE state = 'waiting' AND seq NOT IN ${IN}
       AND NOT EXISTS (SELECT 1 FROM claims c WHERE c.seq = d.seq AND c.holder <> ?)
       AND collection = ifnull(?, collection) AND (? IS NULL OR seq IN ${IN})
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.job = d.job AND j.control = 'paused'))
       SELECT * FROM eligible d
       WHERE NOT EXISTS (SELECT 1 FROM documents e WHERE e.collection = d.collection AND e.id = d.id
         AND e.state = 'waiting' AND e.seq < d.seq
         AND (d.kind = 'put' OR (e.kind = 'patch' AND
           (d.kind <> 'patch' OR ? = 0 OR NOT EXISTS (SELECT 1 FROM eligible p WHERE p.seq = e.seq)))))
       AND NOT (d.kind = 'put' AND EXISTS (SELECT 1 FROM documents l
         WHERE l.collection = d.collection AND l.id = d.id AND l.state = 'waiting'
         AND l.seq > d.seq AND l.kind <> 'put'))
       ORDER BY seq LIMIT ?`,
      JSON.stringify(o.skip ?? []),
      o.holder ?? "",
      o.collection ?? null,
      o.only ? 1 : null,
      JSON.stringify(o.only ?? []),
      o.together ? 1 : 0,
      limit,
    ).map(decode);
  }

  /** The rows are searchable and only their vectors remain to be written. */
  wordsOnly(
    seqs: number[],
    media: Map<number, { file: string; parts: string[] }>,
    sizes?: Map<number, number>,
  ): string[] {
    return this.write(() => {
      const list = JSON.stringify(seqs);
      const rows = this.all(
        `SELECT seq, file FROM documents WHERE state = 'waiting' AND kind = 'put' AND seq IN ${IN}`,
        list,
      );
      for (const { seq } of rows) {
        const kept = media.get(Number(seq));
        this.all(
          `UPDATE documents SET state = 'done', details = json_set(ifnull(details, '{}'), '$.wordsOnly', 1, '$.vectorBytes', ?),
          tries = 0, error = NULL, fields = NULL, file = ? WHERE seq = ?`,
          sizes?.get(Number(seq)) ?? null,
          kept?.file ?? null,
          Number(seq),
        );
        if (kept)
          for (const part of kept.parts)
            this.all("INSERT OR IGNORE INTO parts VALUES (?, ?)", kept.file, part);
      }
      this.all(`DELETE FROM claims WHERE seq IN ${IN}`, list);
      return this.unusedFiles(rows);
    });
  }

  pendingVectors(collection: string): number {
    return Number(
      this.get(
        `SELECT count(*) AS n FROM documents WHERE ${WORDS_ONLY} AND collection = ?`,
        collection,
      )?.n,
    );
  }

  pendingVectorIds(collection: string, ids: string[]): Set<string> {
    const rows = this.all(
      `SELECT id FROM documents WHERE ${WORDS_ONLY} AND collection = ? AND id IN ${IN}`,
      collection,
      JSON.stringify(ids),
    );
    return new Set(rows.map(({ id }) => String(id)));
  }

  owedFor(collection: string, ids: string[]): Map<string, number> {
    const rows = this.all(
      `SELECT id, seq FROM documents WHERE ${PENDING} AND ${OWED} AND collection = ? AND id IN ${IN}`,
      collection,
      JSON.stringify(ids),
    );
    return new Map(rows.map(({ id, seq }) => [String(id), Number(seq)]));
  }

  paused(job: string): boolean {
    return !!this.get("SELECT 1 FROM jobs WHERE job = ? AND control = 'paused'", job);
  }

  owed(limit: number, o: { collection: string; skip: number[]; only?: number[] }): Waiting[] {
    return this.all(
      `SELECT * FROM documents d WHERE ${OWED} AND collection = ?
       AND seq NOT IN ${IN} AND (? IS NULL OR seq IN ${IN})
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.job = d.job AND j.control = 'paused')
       ORDER BY seq DESC LIMIT ?`,
      o.collection,
      JSON.stringify(o.skip),
      o.only ? 1 : null,
      JSON.stringify(o.only ?? []),
      limit,
    ).map(decode);
  }

  /**
   * Claims the waiting saves among these numbers for `holder`, the program that prepares them: no
   * other program takes them while that one lives. A claim ends with the save's waiting.
   */
  claim(seqs: number[], holder: string) {
    this.write(() =>
      this.all(
        `INSERT OR REPLACE INTO claims SELECT seq, ? FROM documents
         WHERE state = 'waiting' AND kind = 'put' AND seq IN ${IN}`,
        holder,
        JSON.stringify(seqs),
      ),
    );
  }

  /** Lets go of claims: those of these numbers, or all of a holder that has ended. */
  unclaim(of: number[] | string) {
    this.write(() =>
      typeof of === "string"
        ? this.all("DELETE FROM claims WHERE holder = ?", of)
        : this.all(`DELETE FROM claims WHERE seq IN ${IN}`, JSON.stringify(of)),
    );
  }

  /** The programs that hold a claim. */
  claimers(): string[] {
    return this.all("SELECT DISTINCT holder FROM claims").map(({ holder }) => String(holder));
  }

  /** How often a reset or a rebuild has dropped tables: work prepared across one is judged again. */
  resets(): number {
    return Number(this.get("SELECT value FROM resets WHERE name = 'resets'")?.value ?? 0);
  }

  /**
   * Which documents were written since `mark` was made, by collection, and the mark for the next
   * time. Nothing is said of them without a mark, or when the ledger cannot tell: a write outside
   * the queue has a number that no row has, and rows are forgotten and lose their ids. The caller
   * holds the step lock, so that no commit is without its note here.
   */
  since(mark?: Mark): { mark: Mark; written?: Map<string, string[]> } {
    return this.write(() => {
      const last = this.last();
      const resets = this.resets();
      const waiting = this.all(
        "SELECT seq FROM documents WHERE state = 'waiting' ORDER BY seq",
      ).map(({ seq }) => Number(seq));
      const wordsOnly = this.all(`SELECT seq FROM documents WHERE ${OWED} ORDER BY seq`).map(
        ({ seq }) => Number(seq),
      );
      const now = { last, resets, waiting, wordsOnly };
      if (!mark || mark.resets !== resets) return { mark: now };
      const pending = [...mark.waiting, ...(mark.wordsOnly ?? [])];
      const waited = new Set(pending);
      const owed = new Set(wordsOnly);
      const settled = this.all(
        "SELECT seq, collection, id FROM documents WHERE state <> 'waiting' AND seq >= ?",
        Math.min(mark.waiting[0] ?? mark.last + 1, mark.wordsOnly?.[0] ?? mark.last + 1),
      ).filter(({ seq }) => Number(seq) > mark.last || waited.has(Number(seq)));
      const wait = waiting.filter((seq) => seq > mark.last || waited.has(seq)).length;
      const all = pending.length + last - mark.last;
      if (settled.length + wait !== all || settled.some(({ id }) => id === ""))
        return { mark: now };
      const written = new Map<string, Set<string>>();
      const already = new Set(mark.wordsOnly);
      for (const { collection, id, seq } of settled) {
        if (already.has(Number(seq)) && owed.has(Number(seq))) continue;
        const ids = written.get(String(collection)) ?? new Set();
        written.set(String(collection), ids.add(String(id)));
      }
      return { mark: now, written: new Map([...written].map(([tree, ids]) => [tree, [...ids]])) };
    });
  }

  /** Counts a reset or a rebuild that drops tables. */
  dropping() {
    this.write(() => {
      this.all(
        `INSERT INTO resets VALUES ('resets', 1)
         ON CONFLICT (name) DO UPDATE SET value = value + 1`,
      );
      this.marksRemoval();
    });
  }

  /**
   * The waiting patches and removals of the documents of these numbers that were queued `before`
   * them, or `after` them.
   */
  beside(seqs: number[], where: "before" | "after"): number[] {
    return this.all(
      `SELECT DISTINCT e.seq FROM documents d JOIN documents e
         ON e.collection = d.collection AND e.id = d.id AND e.state = 'waiting' AND e.kind <> 'put'
         AND e.seq ${where === "before" ? "<" : ">"} d.seq
       WHERE d.seq IN ${IN} ORDER BY e.seq`,
      JSON.stringify(seqs),
    ).map((row) => Number(row.seq));
  }

  /** Those of these numbers whose document has an earlier save or removal waiting. */
  passing(seqs: number[]): Set<number> {
    const rows = this.all(
      `SELECT d.seq FROM documents d WHERE d.seq IN ${IN} AND EXISTS
         (SELECT 1 FROM documents e WHERE e.collection = d.collection AND e.id = d.id
          AND e.state = 'waiting' AND e.seq < d.seq AND e.kind <> 'patch')`,
      JSON.stringify(seqs),
    );
    return new Set(rows.map((row) => Number(row.seq)));
  }

  /**
   * Adds the fields of the patch numbered `by` to a waiting save, in `patched` of its details:
   * the save is then made with them, under the patch's number. Answers whether the save still
   * waited.
   */
  amend(seq: number, fields: Record<string, FieldValue>, by: number): boolean {
    return this.write(() => {
      const row = this.get(
        "SELECT details FROM documents WHERE seq = ? AND state = 'waiting' AND kind = 'put'",
        seq,
      );
      if (!row) return false;
      const details = row.details == null ? {} : (parsed(row.details) as { patched?: object });
      this.all(
        "UPDATE documents SET details = ? WHERE seq = ?",
        json({ ...details, patched: { ...details.patched, ...fields }, patchedBy: by }),
        seq,
      );
      this.outdated([seq]);
      return true;
    });
  }

  /** Marks committed work done. Work replaced or cancelled meanwhile stays as it is. */
  done(seqs: number[]): Change {
    return this.write(() => this.settle("done", seqs));
  }

  /**
   * Notes of done patches and removals that they changed nothing: the index did not hold their
   * document. Their caller counts by it when another program's commit made them.
   */
  missed(seqs: number[]) {
    if (!seqs.length) return;
    this.all(
      `UPDATE documents SET details = '{"missed":true}' WHERE state = 'done' AND seq IN ${IN}`,
      JSON.stringify(seqs),
    );
  }

  /** Which of these a commit noted as `missed`. */
  missedOf(seqs: number[]): Set<number> {
    const rows = this.all(
      `SELECT seq FROM documents WHERE state = 'done' AND details = '{"missed":true}' AND seq IN ${IN}`,
      JSON.stringify(seqs),
    );
    return new Set(rows.map((row) => Number(row.seq)));
  }

  /** Notes of done saves that the index did not hold their document before, or may not have. */
  made(seqs: number[]) {
    if (!seqs.length) return;
    this.all(
      `UPDATE documents SET details = CASE WHEN ${OWED} THEN json_set(details, '$.made', json('true'))
       ELSE '${MADE}' END WHERE state = 'done' AND seq IN ${IN}`,
      JSON.stringify(seqs),
    );
  }

  /**
   * The writes before which, or by which, a document was out of the index, as far as the rows
   * still name it: removals, and saves that made a document. In order.
   */
  *absences(): Generator<{ collection: string; id: string; seq: number }> {
    for (let last = 0; ; ) {
      const rows = this.all(
        `SELECT seq, collection, id FROM documents WHERE seq > ? AND id <> '' AND ${ABSENT}
         ORDER BY seq LIMIT 10000`,
        last,
      );
      if (!rows.length) return;
      for (const { seq, collection, id } of rows)
        yield { collection: String(collection), id: String(id), seq: Number(seq) };
      last = Number(rows.at(-1)!.seq);
    }
  }

  /** Takes waiting work back. Work that was done meanwhile is not in the answer. */
  cancel(seqs: number[]): Change {
    return this.write(() => this.settle("cancelled", seqs));
  }

  /**
   * Settles as replaced the waiting work, numbered below `seq`, of documents that a write outside
   * the queue removed under that number: `ids`, or every document of the collection.
   */
  overtake(collection: string, ids: string[] | undefined, seq: number): Change {
    return this.write(() => {
      this.all(
        `UPDATE documents SET details = details ->> '$.failure' WHERE ${WORDS_ONLY} AND ${UNFINISHED} AND collection = ? AND seq < ?
         AND (? IS NULL OR id IN ${IN})`,
        collection,
        seq,
        ids ? 1 : null,
        JSON.stringify(ids ?? []),
      );
      const rows = this.all(
        `SELECT seq FROM documents WHERE ${PENDING} AND collection = ? AND seq < ?
         AND (? IS NULL OR id IN ${IN})`,
        collection,
        seq,
        ids ? 1 : null,
        JSON.stringify(ids ?? []),
      );
      const seqs = rows.map((row) => Number(row.seq));
      this.outdated(seqs, false);
      return this.settle("replaced", seqs);
    });
  }

  /**
   * Notes a try that failed, which is `counted` unless it says nothing of the document. The work
   * stays waiting when it is to be tried `again`.
   */
  fail(seq: number, error: Failure, again = false, counted = true): Change {
    return this.write(() => {
      this.all(
        `UPDATE documents SET tries = tries + ?, error = ? WHERE seq = ? AND ${PENDING}`,
        Number(counted),
        error.code,
        seq,
      );
      return again ? { seqs: [], files: [] } : this.settle("failed", [seq], error);
    });
  }

  /** A settled row keeps what it was, not what its document holds. */
  private settle(state: Settled, seqs: number[], error?: Failure): Change {
    const list = JSON.stringify(seqs);
    const waiting = `${PENDING} AND seq IN ${IN}`;
    const rows = this.all(
      `SELECT seq, file, kind FROM documents WHERE ${waiting} ORDER BY seq`,
      list,
    );
    if (state === "done")
      for (const row of rows)
        this.settledNow.push([Number(row.seq), Number(row.kind === "remove")]);
    const details =
      state === "failed" || state === "cancelled"
        ? `CASE WHEN ${OWED} THEN json_object('wordsOnly', 1, 'failure', ?3) ELSE ?3 END`
        : state === "done"
          ? `CASE WHEN ${OWED} AND (details ->> '$.made') IS 1 THEN '${MADE}' ELSE ?3 END`
          : "?3";
    this.all(
      `UPDATE documents SET state = ?, fields = NULL, file = NULL, error = ?, details = ${details} WHERE ${waiting}`,
      state,
      error?.code ?? null,
      json(error?.details),
      list,
    );
    this.all(`DELETE FROM claims WHERE seq IN ${IN}`, list);
    return { seqs: rows.map((row) => Number(row.seq)), files: this.unusedFiles(rows) };
  }

  private unusedFiles(rows: Row[]): string[] {
    const files = [
      ...new Set(rows.flatMap(({ file }) => (file == null ? [] : [String(file)]))),
    ].filter((file) => !this.named(file));
    // A queue file's parts go with it, unless another waiting queue file names them too.
    const parts = new Set<string>();
    for (const file of files) {
      for (const { part } of this.all("DELETE FROM parts WHERE file = ? RETURNING part", file))
        parts.add(String(part));
    }
    return [...files, ...[...parts].filter((part) => !this.named(part))];
  }

  /**
   * Records that queue files and a copy can hold earlier values of these documents, which waited
   * to be saved, and the vector cache what was embedded of them. They go as the earlier version of
   * a document that was saved again does. The record of a removal has the ids itself: they are not
   * `named` here then.
   */
  private outdated(seqs: number[], named = true) {
    const ids: Record<string, string[]> = {};
    for (const { collection, id } of this.all(
      `SELECT DISTINCT collection, id FROM documents WHERE seq IN ${IN}`,
      JSON.stringify(seqs),
    ))
      (ids[String(collection)] ??= []).push(String(id));
    if (!Object.keys(ids).length) return;
    const id = crypto.randomUUID();
    this.erasure(id, {
      id,
      at: Date.now(),
      rewrittenAt: 0,
      exactFragments: true,
      fragments: {},
      vectors: [],
      media: [],
      unused: true,
      unusedIn: Object.keys(ids),
      ...(named && { ids }),
      replaced: true,
    } satisfies Removal);
  }

  /** Whether waiting work names this queue file, or names it as a part of its own. */
  named(file: string): boolean {
    return !!this.get(`SELECT 1 FROM (${WAITING_FILES}) WHERE file = ?`, file);
  }

  /** The queue files of a collection's waiting documents, and how many each has. */
  waitingFiles(collection: string): { file: string; documents: number }[] {
    return this.all(
      `SELECT file, count(*) AS n FROM documents
       WHERE ${PENDING} AND collection = ? AND file IS NOT NULL GROUP BY file`,
      collection,
    ).map(({ file, n }) => ({ file: String(file), documents: Number(n) }));
  }

  /** The queue files that waiting work names, and their parts. */
  files(): string[] {
    return this.all(`${WAITING_FILES} ORDER BY file`).map(({ file }) => String(file));
  }

  /** The queue file of a waiting document. An erasure can have written it again under a new name. */
  fileOf(seq: number): string | undefined {
    return this.get(
      `SELECT file FROM documents WHERE seq = ? AND ${PENDING} AND file IS NOT NULL`,
      seq,
    )?.file as string | undefined;
  }

  /**
   * The queue files that can hold more than what waits: a document of the request is settled, or
   * was patched. With each, the ids that wait and the fields that patches laid over them.
   */
  outgrown(): Map<string, Map<string, Record<string, FieldValue> | undefined>> {
    const found = new Map<string, Map<string, Record<string, FieldValue> | undefined>>();
    for (const row of this.all(
      `SELECT file, id, json_extract(details, '$.patched') AS patched FROM documents
       WHERE ${PENDING} AND file IN (SELECT d.file FROM documents d
         WHERE ${pending("d.")} AND d.file IS NOT NULL
         AND (json_extract(d.details, '$.patched') IS NOT NULL OR EXISTS
           (SELECT 1 FROM documents e WHERE e.job = d.job AND e.state <> d.state)))`,
    )) {
      const file = String(row.file);
      if (!found.has(file)) found.set(file, new Map());
      found.get(file)!.set(String(row.id), parsed(row.patched) as Record<string, FieldValue>);
    }
    return found;
  }

  /**
   * Names `to` in place of the queue file `from`, with those of its parts that are in `parts`, as
   * its documents name them. Answers whether waiting work still named `from`, and the parts that
   * nothing names now.
   */
  refile(from: string, to: string, parts: string[]): { named: boolean; gone: string[] } {
    return this.write(() => {
      const rows = this.all(
        `SELECT seq, fields, details FROM documents WHERE ${PENDING} AND file = ?`,
        from,
      );
      for (const { seq, fields, details } of rows) {
        const { patched } = (parsed(details) ?? {}) as { patched?: object };
        const now = fields == null ? undefined : { ...(parsed(fields) as object), ...patched };
        this.all(
          "UPDATE documents SET file = ?, fields = ? WHERE seq = ?",
          to,
          json(now),
          Number(seq),
        );
      }
      if (!rows.length) return { named: false, gone: [] };
      const before = this.all("DELETE FROM parts WHERE file = ? RETURNING part", from).map(
        ({ part }) => String(part),
      );
      const left = new Set(parts);
      for (const part of before)
        if (left.has(part)) this.all("INSERT OR IGNORE INTO parts VALUES (?, ?)", to, part);
      const gone = before.filter((part) => !this.named(part));
      return { named: true, gone };
    });
  }

  /**
   * How many documents wait and have failed, over every job, and when the first that waits was
   * queued. It reads none of the others: a month of answered saves is still here.
   */
  backlog(): { waiting: number; failed: number; oldest?: number } {
    const row = this.get(
      `SELECT (SELECT count(*) FROM documents WHERE ${PENDING} AND seq > 0) AS waiting,
         (SELECT count(*) FROM documents WHERE state = 'failed') AS failed,
         (SELECT created FROM jobs WHERE job =
           (SELECT job FROM documents WHERE ${PENDING} AND seq > 0 ORDER BY seq LIMIT 1)) AS oldest`,
    )!;
    const { waiting, failed, oldest } = row;
    return {
      waiting: Number(waiting),
      failed: Number(failed),
      ...(oldest != null && { oldest: Number(oldest) }),
    };
  }

  /** A job and its counts, or nothing when there is no such job. */
  job(job: string): JobCounts | undefined {
    const row = this.get("SELECT * FROM jobs WHERE job = ?", job);
    if (!row) return undefined;
    const counts: Record<string, number> = Object.fromEntries(
      this.all(
        `SELECT ${STATE} AS state, count(*) AS n FROM documents WHERE job = ? GROUP BY 1`,
        job,
      ).map(({ state, n }) => [state, Number(n)]),
    );
    const failed = this.all(
      `SELECT id, error, CASE WHEN ${UNFINISHED} THEN details ->> '$.failure' ELSE details END AS details
       FROM documents WHERE job = ? AND state = 'failed' ORDER BY seq`,
      job,
    );
    const count = (state: State) => counts[state] ?? 0;
    return {
      job,
      collection: String(row.collection),
      ...(row.control != null && { control: row.control as "paused" | "cancelled" }),
      created: Number(row.created),
      ...(row.details != null && { details: parsed(row.details) }),
      total: Object.values(counts).reduce((sum, n) => sum + n, 0),
      waiting: count("waiting") + count("wordsOnly"),
      wordsOnly: count("wordsOnly"),
      done: count("done"),
      failed: count("failed"),
      cancelled: count("cancelled"),
      replaced: count("replaced"),
      errors: failed.map((item) => ({ id: String(item.id), error: failure(item)! })),
    };
  }

  /** Replaces what a job records of itself, such as its price. */
  describe(job: string, details: unknown) {
    this.write(() => this.all("UPDATE jobs SET details = ? WHERE job = ?", json(details), job));
  }

  /**
   * Pauses a job, lets it go on, or cancels its waiting work. A job with nothing waiting, or a
   * cancelled one, stays as it is.
   */
  control(job: string, action: "pause" | "resume" | "cancel"): Change {
    return this.write(() => {
      const none: Change = { seqs: [], files: [] };
      const now = this.job(job);
      if (!now?.waiting || now.control === "cancelled") return none;
      const control = { pause: "paused", resume: null, cancel: "cancelled" }[action];
      this.all("UPDATE jobs SET control = ? WHERE job = ?", control, job);
      if (action !== "cancel") return none;
      const rows = this.all(`SELECT seq FROM documents WHERE job = ? AND ${PENDING}`, job);
      return this.settle(
        "cancelled",
        rows.map((row) => Number(row.seq)),
      );
    });
  }

  /** The last job that changes the folder's embedders. It has no documents of its own. */
  reindexing<T>():
    | { job: string; collection: string; control?: "paused" | "cancelled"; details: T }
    | undefined {
    const row = this.get(
      `SELECT * FROM jobs WHERE ${REINDEX} IS NOT NULL ORDER BY created DESC, rowid DESC LIMIT 1`,
    );
    if (!row) return undefined;
    return {
      job: String(row.job),
      collection: String(row.collection),
      ...(row.control != null && { control: row.control as "paused" | "cancelled" }),
      details: parsed(row.details) as T,
    };
  }

  /** Pauses that job, lets it go on, or ends it. */
  steer(job: string, control: "paused" | "cancelled" | null) {
    this.write(() => this.all("UPDATE jobs SET control = ? WHERE job = ?", control, job));
  }

  /** Drops the jobs queued before `cutoff` that have nothing waiting, with their documents. */
  forget(cutoff: number) {
    this.write(() => {
      const ended = `created < ? AND ifnull(details ->> '$.reindex.open', 0) = 0 AND NOT EXISTS
        (SELECT 1 FROM documents d WHERE d.job = jobs.job AND ${pending("d.")})`;
      const theirs = `job IN (SELECT job FROM jobs WHERE ${ended})`;
      const told = this.get(
        `SELECT max(seq) AS seq FROM documents WHERE ${theirs} AND ${ABSENT}`,
        cutoff,
      );
      if (told?.seq != null) this.raise("untold", Number(told.seq));
      // Expire the job and its errors. Keep only the write number and identity of a
      // words-only document until resend or removal clears its marker.
      this.all(
        `UPDATE documents SET job = '', state = 'cancelled', tries = 0, error = NULL,
         details = '{"wordsOnly":1}' WHERE ${theirs} AND ${UNFINISHED}`,
        cutoff,
      );
      this.all("DELETE FROM documents WHERE job = '' AND details IS NULL");
      this.all(`DELETE FROM documents WHERE ${theirs}`, cutoff);
      this.all(`DELETE FROM jobs WHERE ${ended}`, cutoff);
    });
  }

  /**
   * Clears the ids of removed documents from their settled rows and from their jobs' details.
   * `checkpoint` then takes them out of the file. Where the folder has a copy, the outbox holds
   * the ids until `published`. Rows after `through` keep theirs: they can be of a document that was
   * saved again since it was found to be gone.
   */
  erase(collection: string, ids: string[], through = this.last()) {
    const list = JSON.stringify(ids);
    const settled = `collection = ? AND NOT ${PENDING} AND seq <= ${through} AND id IN ${IN}`;
    this.write(() => {
      const jobs = this.all(
        `SELECT job, details FROM jobs WHERE details IS NOT NULL
         AND job IN (SELECT job FROM documents WHERE ${settled})`,
        collection,
        list,
      );
      for (const { job, details } of jobs)
        this.all(
          "UPDATE jobs SET details = ? WHERE job = ?",
          json(without(parsed(details), new Set(ids))),
          String(job),
        );
      this.all(`UPDATE documents SET id = '', details = NULL WHERE ${settled}`, collection, list);
      // A change file already in the copy can hold the ids, so the next publish cuts a new base.
      this.rebase();
    });
  }

  /** Where the folder has a copy: its next publish cuts a new base and uploads no change file. */
  rebase() {
    this.write(() => {
      if (this.copied()) this.mark("base", crypto.randomUUID());
    });
  }

  /**
   * Moves every commit into the ledger's one file and empties the file beside it. Answers whether
   * it finished: a program in the middle of a read holds it up, and the caller tries again.
   */
  checkpoint(): boolean {
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      return this.get("PRAGMA wal_checkpoint(TRUNCATE)")?.busy === 0;
    } catch (error) {
      if (isBusy(error)) return false;
      throw error;
    } finally {
      this.db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`);
    }
  }

  /** The recorded vendor jobs of one embedder with these keys. */
  vendorJobs(embedder: string, keys: Key[]): JobRecord[] {
    const one = "SELECT * FROM vendor_jobs WHERE embedder = ? AND sha256 = ? AND view = ?";
    return keys.flatMap(({ sha256, view }) =>
      this.all(one, embedder, sha256, view).map((row) => ({
        sha256,
        view,
        job: String(row.job),
        ...(row.segments != null && { segments: parsed(row.segments) }),
      })),
    );
  }

  /** Records vendor jobs when they are submitted, replacing any with the same key. */
  recordVendorJobs(embedder: string, jobs: JobRecord[]) {
    this.write(() => {
      for (const { sha256, view, job, segments } of jobs)
        this.all(
          "INSERT OR REPLACE INTO vendor_jobs VALUES (?, ?, ?, ?, ?)",
          embedder,
          sha256,
          view,
          job,
          json(segments),
        );
    });
  }

  removeVendorJobs(embedder: string, keys: Key[]) {
    this.write(() => {
      for (const { sha256, view } of keys)
        this.all(
          "DELETE FROM vendor_jobs WHERE embedder = ? AND sha256 = ? AND view = ?",
          embedder,
          sha256,
          view,
        );
    });
  }

  /** Every recorded vendor job's key. */
  vendorJobKeys(): (Key & { embedder: string })[] {
    return this.all("SELECT embedder, sha256, view FROM vendor_jobs").map((row) => ({
      embedder: String(row.embedder),
      sha256: String(row.sha256),
      view: String(row.view),
    }));
  }

  /** Forgets the vendor jobs of the embedders whose name starts with `prefix`, or all of them. */
  clearVendorJobs(prefix = "") {
    this.write(() =>
      this.all("DELETE FROM vendor_jobs WHERE substr(embedder, 1, length(?1)) = ?1", prefix),
    );
  }

  /**
   * The swap marks. The folder has a copy from its first mark on, and fills the outbox from then.
   * `base` is set, to a new value each time, when the copy needs a new base; `queue` is the
   * publisher's list of the queue files in the copy; `dropped` lists the tables a reset dropped
   * that the copy still holds. `index` is the index's own id, set by its first publish and kept by
   * every folder that takes the copy over. `pulse` is the mark of a swap that changes nothing else.
   */
  marks(): {
    index?: string;
    pulse?: string;
    landed?: string;
    sending?: string;
    base?: string;
    queue?: string;
    dropped?: string;
    taken?: string;
    forget?: string;
  } {
    return Object.fromEntries(
      this.all("SELECT * FROM marks").map(({ name, mark }) => [name, mark]),
    );
  }

  /** Sets a mark, or clears it. */
  mark(
    name:
      | "index"
      | "pulse"
      | "landed"
      | "sending"
      | "base"
      | "queue"
      | "dropped"
      | "taken"
      | "forget",
    mark: string | undefined,
  ) {
    this.write(() => {
      this.all("DELETE FROM marks WHERE name = ?", name);
      if (mark !== undefined) this.all("INSERT INTO marks VALUES (?, ?)", name, mark);
    });
  }

  /** This folder's own mark, which no copy carries: a folder restored from one has another. */
  home(): string {
    return this.write(() => {
      const held = this.get("SELECT mark FROM home")?.mark;
      if (held != null) return String(held);
      const made = crypto.randomUUID();
      this.all("INSERT INTO home VALUES (?)", made);
      return made;
    });
  }

  /** The parts sent ahead, and whether each is in the copy. */
  ahead(): Map<string, boolean> {
    return new Map(
      this.all("SELECT name, done FROM ahead").map(({ name, done }) => [String(name), !!done]),
    );
  }

  /**
   * Lists parts as being sent ahead, so that nothing deletes them from the copy meanwhile. Answers
   * those that are not known to be there, and of those the ones listed just now and the ones that
   * wait to be deleted.
   */
  sendAhead(names: string[]): { left: string[]; fresh: string[]; deleting: string[] } {
    return this.write(() => {
      const fresh = names.filter(
        (name) =>
          this.all("INSERT OR IGNORE INTO ahead VALUES (?, 0) RETURNING name", name).length > 0,
      );
      const held = this.ahead();
      const deleting = new Set(this.deletes());
      const left = names.filter((name) => !held.get(name));
      return { left, fresh, deleting: left.filter((name) => deleting.has(name)) };
    });
  }

  /** Records that parts sent ahead are in the copy. */
  sentAhead(names: string[]) {
    this.write(() =>
      this.all(`UPDATE ahead SET done = 1 WHERE name IN ${IN}`, JSON.stringify(names)),
    );
  }

  /** Forgets parts sent ahead: a landed record names them, or they are to be deleted. */
  dropAhead(names: string[]) {
    this.write(() => this.all(`DELETE FROM ahead WHERE name IN ${IN}`, JSON.stringify(names)));
  }

  /** Whether the folder has a copy in a bucket: it has published, or adopted one. */
  copied(): boolean {
    return !!this.get("SELECT 1 FROM marks");
  }

  /**
   * States that a reset dropped these tables, for the folder's copy: only a table named here leaves
   * the copy. A table that is merely missing never does. Their files are gone from the disk by now.
   */
  dropped(names: string[]) {
    this.write(() => {
      // They went with the table, and a new one of its name can have files of the same names.
      for (const name of names)
        this.all(
          "DELETE FROM kept WHERE substr(path, 1, ?1) = ?2",
          name.length + 7,
          `${name}.lance/`,
        );
      if (!this.copied() || !names.length) return;
      const before: string[] = JSON.parse(this.marks().dropped ?? "[]");
      this.mark("dropped", JSON.stringify([...new Set([...before, ...names])]));
    });
  }

  /** The files still here from when this folder was a follower's: all, or those since before `before`. */
  kept(before = Number.MAX_SAFE_INTEGER): string[] {
    return this.all("SELECT path FROM kept WHERE since < ? ORDER BY path", before).map(({ path }) =>
      String(path),
    );
  }

  /** Whether `kept` names any. */
  keeps(before = Number.MAX_SAFE_INTEGER): boolean {
    return this.get("SELECT 1 FROM kept WHERE since < ? LIMIT 1", before) !== undefined;
  }

  /** States that these files are deleted. */
  unkept(paths: string[]) {
    this.write(() => this.all(`DELETE FROM kept WHERE path IN ${IN}`, JSON.stringify(paths)));
  }

  /** The change files not yet published, in order. Each is one transaction. */
  outbox(): { n: number; changes: Uint8Array }[] {
    return this.all("SELECT * FROM outbox ORDER BY n").map(({ n, changes }) => ({
      n: Number(n),
      changes: changes as Uint8Array,
    }));
  }

  /** The last change file not yet published, and the bytes of them all, without reading them. */
  unpublished(): { through: number; bytes: number } {
    const sql =
      "SELECT ifnull(max(n), 0) AS n, ifnull(sum(length(changes)), 0) AS bytes FROM outbox";
    const row = this.get(sql);
    return { through: Number(row?.n), bytes: Number(row?.bytes) };
  }

  /** Drops the change files up to `through`, once a swap that carries them has landed. */
  published(through: number) {
    this.write(() => {
      this.all("DELETE FROM outbox WHERE n <= ?", through);
      this.all("DELETE FROM unpublished WHERE n <= ?", through);
    });
  }

  /**
   * Removals done here that the copy does not have yet, each with its outbox number: all of them,
   * or one job's.
   */
  unpublishedRemovals(job?: string): { seq: number; n: number }[] {
    return this.all(
      `SELECT seq, n FROM unpublished WHERE removal = 1 AND (?1 IS NULL OR seq IN
       (SELECT seq FROM documents WHERE job = ?1)) ORDER BY seq`,
      job ?? null,
    ).map(({ seq, n }) => ({ seq: Number(seq), n: Number(n) }));
  }

  /** How many documents of this job are done here that the copy does not have yet. */
  unpublishedOf(job: string): number {
    const sql =
      "SELECT count(*) AS n FROM unpublished WHERE seq IN (SELECT seq FROM documents WHERE job = ?)";
    return Number(this.get(sql, job)?.n);
  }

  /** How many saves, patches and removals are done here that the copy does not have yet. */
  lacking(): number {
    return Number(this.get("SELECT count(*) AS n FROM unpublished")?.n);
  }

  /**
   * Writes a base to the new file `path`: the copied tables as they are now, with no local table
   * and no freed page. Answers the last change file the base already holds, for `published`. The
   * base and that number are of one moment.
   */
  base(path: string): number {
    if (this.open) throw new Error("A base is not cut inside a transaction.");
    this.all("ATTACH ? AS base", path);
    try {
      this.db.exec("BEGIN");
      for (const [name, columns] of Object.entries(COPIED))
        this.db.exec(
          `CREATE TABLE base.${name}(${columns}); INSERT INTO base.${name} SELECT * FROM main.${name}`,
        );
      const through = Number(this.get("SELECT ifnull(max(n), 0) AS n FROM outbox")?.n);
      this.db.exec("COMMIT");
      return through;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.db.exec("DETACH base");
    }
  }

  /** The files of the copy waiting to be deleted. */
  deletes(): string[] {
    return this.all("SELECT name FROM deletes ORDER BY name").map(({ name }) => String(name));
  }

  /**
   * Lists files of the copy for deletion, so a crash does not forget them. A part that is being
   * sent ahead of its job is left: its job will name it.
   */
  toDelete(names: string[]) {
    this.write(() => {
      for (const name of names)
        this.all(
          "INSERT OR IGNORE INTO deletes SELECT ? WHERE NOT EXISTS (SELECT 1 FROM ahead WHERE name = ?1)",
          name,
        );
    });
  }

  /** Takes deleted files off the list. */
  deleted(names: string[]) {
    this.write(() => this.all(`DELETE FROM deletes WHERE name IN ${IN}`, JSON.stringify(names)));
  }
}

const failure = (row: Row): Failure | undefined =>
  row.error == null
    ? undefined
    : {
        code: String(row.error),
        ...(row.details != null && { details: parsed(row.details) }),
      };

function decode(row: Row): Waiting {
  return {
    seq: Number(row.seq),
    job: String(row.job),
    collection: String(row.collection),
    id: String(row.id),
    kind: row.kind as Work["kind"],
    tries: Number(row.tries),
    ...(row.fields != null && { fields: parsed(row.fields) }),
    ...(row.details != null && { details: parsed(row.details) }),
    ...(row.file != null && { file: String(row.file) }),
  };
}
