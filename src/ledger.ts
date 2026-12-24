/**
 * The ledger of one index folder: a SQLite file that every program on the folder shares. It holds
 * the documents waiting to be indexed, their jobs, the vendor jobs already paid for and the save
 * counter: names, numbers and fields. It never holds text, media, vectors or a message that could
 * quote a document.
 */
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { GroveIndexError } from "./errors.ts";
import type { FieldValue, JobRecord } from "./store.ts";

/** The tables a copy of the ledger carries. A change file needs each to have a primary key. */
export const COPIED = {
  counter: "name TEXT PRIMARY KEY, value INTEGER NOT NULL",
  documents:
    "seq INTEGER PRIMARY KEY, job TEXT NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, tries INTEGER NOT NULL, fields TEXT, file TEXT, error TEXT, details TEXT",
  jobs: "job TEXT PRIMARY KEY, collection TEXT NOT NULL, control TEXT, created INTEGER NOT NULL, details TEXT",
  vendor_jobs:
    "embedder TEXT NOT NULL, sha256 TEXT NOT NULL, view TEXT NOT NULL, job TEXT NOT NULL, segments TEXT, PRIMARY KEY (embedder, sha256, view)",
} as const;

/** This folder's own book-keeping, which no copy carries. */
export const LOCAL = {
  /** The changes of each transaction since the folder had a copy, until they are published. */
  outbox: "n INTEGER PRIMARY KEY AUTOINCREMENT, changes BLOB NOT NULL",
  /** The marks of the last swap known to have landed and of the one being sent. */
  marks: "name TEXT PRIMARY KEY, mark TEXT NOT NULL",
  /** Files of the copy that nothing names any more. */
  deletes: "name TEXT PRIMARY KEY",
} as const;

const INDEXES = [
  "documents_waiting ON documents(collection, id) WHERE state = 'waiting'",
  "documents_file ON documents(file) WHERE state = 'waiting'",
  "documents_job ON documents(job, state)",
];

/** How long a transaction waits for another program's. Each is a few statements, with no `await`. */
const BUSY_MS = 10_000;

const SETTLED = ["done", "failed", "cancelled", "replaced"] as const;
type Settled = (typeof SETTLED)[number];

/** One document's work. A put or a removal replaces the waiting work of its id; a patch waits for it. */
export interface Work {
  id: string;
  kind: "put" | "patch" | "remove";
  fields?: Record<string, FieldValue>;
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

export interface JobCounts extends Record<Settled | "waiting" | "total", number> {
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

export class Ledger {
  private readonly db: DatabaseSync;
  private open = false;

  /** Opens the ledger of the folder `dir`, making it when there is none. */
  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, "ledger.db"), { timeout: BUSY_MS });
    // A commit is on disk before it is answered, and a deleted row leaves no bytes behind.
    const settings = { journal_mode: "wal", synchronous: 2, secure_delete: 1 };
    for (const [name, value] of Object.entries(settings)) {
      this.db.exec(`PRAGMA ${name} = ${value}`);
      if (this.get(`PRAGMA ${name}`)?.[name] !== value) {
        this.db.close();
        // SQLite's write-ahead mode and its file locks are not safe on a network drive.
        throw new GroveIndexError(
          "store_settings_invalid",
          `The ledger in ${dir} did not take ${name} = ${value}.`,
          {
            hint: "The index folder must be on a disk attached to the machine, not a network drive.",
          },
        );
      }
    }
    for (const [name, columns] of Object.entries({ ...COPIED, ...LOCAL }))
      this.db.exec(`CREATE TABLE IF NOT EXISTS ${name}(${columns})`);
    for (const index of INDEXES) this.db.exec(`CREATE INDEX IF NOT EXISTS ${index}`);
  }

  close() {
    this.db.close();
  }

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
    const sessions = Object.keys(COPIED).map((table) => this.db.createSession({ table }));
    try {
      this.db.exec("BEGIN IMMEDIATE");
      this.open = true;
      const result = work();
      const changes = Buffer.concat(sessions.map((session) => session.changeset()));
      if (changes.length && this.get("SELECT 1 FROM marks"))
        this.all("INSERT INTO outbox(changes) VALUES (?)", changes);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.open = false;
      for (const session of sessions) session.close();
    }
  }

  /** The last number given to a document. It only goes up, also after `forget`. */
  last(): number {
    return Number(this.get("SELECT value FROM counter WHERE name = 'seq'")?.value ?? 0);
  }

  /**
   * Queues one request's documents as a job and numbers them in order. A put or a removal replaces
   * the waiting work of its id. Answers nothing, and changes nothing, when the job is known: a
   * request sent again.
   */
  queue(request: {
    job: string;
    collection: string;
    documents: Work[];
    /** The request's queue file. */
    file?: string;
    details?: unknown;
  }): Change | undefined {
    const { job, collection, documents, file } = request;
    if (![job, collection, ...documents.map(({ id }) => id)].every((name) => name.isWellFormed()))
      throw new RangeError("Invalid ledger identifier");
    return this.write(() => {
      if (this.get("SELECT 1 FROM jobs WHERE job = ?", job)) return undefined;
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
      for (const { id, kind, fields } of documents) {
        if (kind !== "patch") {
          const older = this.all(
            "SELECT seq FROM documents WHERE collection = ? AND id = ? AND state = 'waiting'",
            collection,
            id,
          );
          replaced.push(...older.map((row) => Number(row.seq)));
        }
        this.all(
          "INSERT INTO documents VALUES (?, ?, ?, ?, ?, 'waiting', 0, ?, ?, NULL, NULL)",
          ++seq,
          job,
          collection,
          id,
          kind,
          json(fields),
          file ?? null,
        );
      }
      const { files } = this.settle("replaced", replaced);
      return { seqs: documents.map((_, i) => first + i), files };
    });
  }

  /** Waiting work in order, with its fields: all of it, or one collection's. */
  waiting(collection?: string): Waiting[] {
    return this.all(
      "SELECT * FROM documents WHERE state = 'waiting' AND collection = ifnull(?, collection) ORDER BY seq",
      collection ?? null,
    ).map(decode);
  }

  /**
   * The next batch, in order: work with no earlier waiting work for its id, in a job that is not
   * paused. `skip` names work the caller leaves waiting, such as work it lacks a key for.
   */
  take(limit: number, skip: number[] = []): Waiting[] {
    return this.all(
      `SELECT * FROM documents d WHERE state = 'waiting' AND seq NOT IN ${IN}
       AND NOT EXISTS (SELECT 1 FROM documents e WHERE e.collection = d.collection AND e.id = d.id
         AND e.state = 'waiting' AND e.seq < d.seq)
       AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.job = d.job AND j.control = 'paused')
       ORDER BY seq LIMIT ?`,
      JSON.stringify(skip),
      limit,
    ).map(decode);
  }

  /** Marks committed work done. Work replaced or cancelled meanwhile stays as it is. */
  done(seqs: number[]): Change {
    return this.write(() => this.settle("done", seqs));
  }

  /** Takes waiting work back. Work that was done meanwhile is not in the answer. */
  cancel(seqs: number[]): Change {
    return this.write(() => this.settle("cancelled", seqs));
  }

  /** Counts a try that failed. The work stays waiting when it is to be tried `again`. */
  fail(seq: number, error: Failure, again = false): Change {
    return this.write(() => {
      this.all(
        "UPDATE documents SET tries = tries + 1, error = ?, details = ? WHERE seq = ? AND state = 'waiting'",
        error.code,
        json(error.details),
        seq,
      );
      return again ? { seqs: [], files: [] } : this.settle("failed", [seq], error);
    });
  }

  /** A settled row keeps what it was, not what its document holds. */
  private settle(state: Settled, seqs: number[], error?: Failure): Change {
    const list = JSON.stringify(seqs);
    const waiting = `state = 'waiting' AND seq IN ${IN}`;
    const rows = this.all(`SELECT seq, file FROM documents WHERE ${waiting} ORDER BY seq`, list);
    this.all(
      `UPDATE documents SET state = ?, fields = NULL, file = NULL, error = ?, details = ? WHERE ${waiting}`,
      state,
      error?.code ?? null,
      json(error?.details),
      list,
    );
    const files = new Set(rows.flatMap(({ file }) => (file == null ? [] : [String(file)])));
    return {
      seqs: rows.map((row) => Number(row.seq)),
      files: [...files].filter((file) => !this.named(file)),
    };
  }

  /** Whether waiting work names this queue file. */
  named(file: string): boolean {
    return !!this.get("SELECT 1 FROM documents WHERE state = 'waiting' AND file = ?", file);
  }

  /** The queue files that waiting work names. */
  files(): string[] {
    return this.all(
      "SELECT DISTINCT file FROM documents WHERE state = 'waiting' AND file IS NOT NULL ORDER BY file",
    ).map(({ file }) => String(file));
  }

  /** A job and its counts, or nothing when there is no such job. */
  job(job: string): JobCounts | undefined {
    const row = this.get("SELECT * FROM jobs WHERE job = ?", job);
    if (!row) return undefined;
    const rows = this.all("SELECT * FROM documents WHERE job = ? ORDER BY seq", job);
    const count = (state: string) => rows.filter((item) => item.state === state).length;
    return {
      job,
      collection: String(row.collection),
      ...(row.control != null && { control: row.control as "paused" | "cancelled" }),
      created: Number(row.created),
      ...(row.details != null && { details: parsed(row.details) }),
      total: rows.length,
      waiting: count("waiting"),
      done: count("done"),
      failed: count("failed"),
      cancelled: count("cancelled"),
      replaced: count("replaced"),
      errors: rows
        .filter((item) => item.state === "failed")
        .map((item) => ({ id: String(item.id), error: failure(item)! })),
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
      const rows = this.all("SELECT seq FROM documents WHERE job = ? AND state = 'waiting'", job);
      return this.settle(
        "cancelled",
        rows.map((row) => Number(row.seq)),
      );
    });
  }

  /** Drops the jobs queued before `cutoff` that have nothing waiting, with their documents. */
  forget(cutoff: number) {
    this.write(() => {
      const ended = `created < ? AND NOT EXISTS
        (SELECT 1 FROM documents d WHERE d.job = jobs.job AND d.state = 'waiting')`;
      this.all(`DELETE FROM documents WHERE job IN (SELECT job FROM jobs WHERE ${ended})`, cutoff);
      this.all(`DELETE FROM jobs WHERE ${ended}`, cutoff);
    });
  }

  /**
   * Clears the ids of removed documents from their settled rows. `checkpoint` then takes them out
   * of the file.
   */
  erase(collection: string, ids: string[]) {
    this.write(() =>
      this.all(
        `UPDATE documents SET id = '', details = NULL WHERE collection = ? AND state <> 'waiting' AND id IN ${IN}`,
        collection,
        JSON.stringify(ids),
      ),
    );
  }

  /** Moves every commit into the ledger's one file and empties the file beside it. */
  checkpoint() {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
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

  /** The swap marks. The folder has a copy from its first mark on, and fills the outbox from then. */
  marks(): { landed?: string; sending?: string } {
    return Object.fromEntries(
      this.all("SELECT * FROM marks").map(({ name, mark }) => [name, mark]),
    );
  }

  /** Sets a mark, or clears it. */
  mark(name: "landed" | "sending", mark: string | undefined) {
    this.write(() => {
      this.all("DELETE FROM marks WHERE name = ?", name);
      if (mark !== undefined) this.all("INSERT INTO marks VALUES (?, ?)", name, mark);
    });
  }

  /** The change files not yet published, in order. Each is one transaction. */
  outbox(): { n: number; changes: Uint8Array }[] {
    return this.all("SELECT * FROM outbox ORDER BY n").map(({ n, changes }) => ({
      n: Number(n),
      changes: changes as Uint8Array,
    }));
  }

  /** Drops the change files up to `through`, once a swap that carries them has landed. */
  published(through: number) {
    this.write(() => this.all("DELETE FROM outbox WHERE n <= ?", through));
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

  /** Lists files of the copy for deletion, so a crash does not forget them. */
  toDelete(names: string[]) {
    this.write(() => {
      for (const name of names) this.all("INSERT OR IGNORE INTO deletes VALUES (?)", name);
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
    ...(row.file != null && { file: String(row.file) }),
  };
}
