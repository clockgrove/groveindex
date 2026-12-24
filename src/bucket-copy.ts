/**
 * The copy of one index folder in a bucket. Files go up under names that never replace another;
 * then one small record, `current`, is changed to name them, and only if nobody changed it since it
 * was read. That swap decides which folder may write. No clock decides what is safe, and no listing
 * decides what is current.
 */
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListMultipartUploadsCommand,
  type ListMultipartUploadsCommandOutput,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { GroveIndexError } from "./errors.ts";
import { manifestFiles } from "./lance-files.ts";
import { COPIED, Ledger, LOCAL } from "./ledger.ts";
import { lock } from "./ledger-lock.ts";
import { dropS3Object, listS3Objects, readS3Object } from "./s3-request.ts";

/** A bucket, or a place below a prefix in one. */
export interface Bucket {
  client: S3Client;
  target: (key: string) => { Bucket: string; Key: string };
}

/** What `current` holds. A field this version does not know is kept by every swap. */
export interface Current {
  /** The format number of the index. */
  format: number;
  /** The mark of the swap that wrote this record. */
  mark: string;
  /** For each table, the name of the manifest of its published version. */
  tables: Record<string, string>;
  ledger: {
    base: string;
    /** The bytes of the base, and of the change files after it. */
    size: number;
    grown: number;
    /** How many change files follow the base: its name and a number from 1. */
    changes: number;
    /** Which columns the copied tables had when the base was cut. */
    layout: string;
    /** A hash over the change files in order, each chained to the one before. */
    chain: string;
    /** The last change of the writing folder's outbox the record holds. Absent after a takeover. */
    through?: number;
  };
}

/** A record of `current` and the tag it was read or written under. */
export interface Applied {
  record: Current;
  etag: string;
}

/** `current` carries the mark of another folder, or is gone: this folder no longer writes the copy. */
export class Replaced extends GroveIndexError {
  constructor() {
    super("conflict", "Another server has taken over this index's copy in the bucket.", {
      hint: "This folder no longer publishes. Stop this server, or make it the writer again with the adopt command once the other is stopped.",
    });
  }
}

/** A file that `current` named is gone: the writer published again and tidied. */
class Gone extends Error {}

const CURRENT = "current";
const LAYOUT = createHash("sha256").update(JSON.stringify(COPIED)).digest("hex").slice(0, 16);
/** The hash of the change files so far, with one more. */
const chained = (chain: string, changes: Uint8Array) =>
  createHash("sha256").update(chain).update(changes).digest("hex");
/** Requests at once: well below the 50 connections the S3 client keeps, so searches get through. */
const PARALLEL = 16;
/** A larger file goes up in parts of this size, each read from disk as it is sent. */
const PART = 64 * 2 ** 20;
/** How long a request for `current` may take before its reply counts as lost. */
const REQUEST_MS = 5_000;
/** The first pause before a failed publish is tried again, and the longest. Each pause doubles. */
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 300_000;
const WAITING_FILES =
  "SELECT DISTINCT file FROM documents WHERE state = 'waiting' AND file IS NOT NULL";

const status = (error: unknown) =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
const refused = (error: unknown) => [409, 412].includes(status(error) ?? 0);

/** Does `work` for every item, a few at a time. The first failure stops the rest. */
async function each<T>(items: Iterable<T>, work: (item: T) => Promise<unknown>) {
  const left = [...items];
  const worker = async () => {
    try {
      for (let item = left.shift(); item !== undefined; item = left.shift()) await work(item);
    } catch (error) {
      left.length = 0;
      throw error;
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
}

async function get(bucket: Bucket, key: string) {
  try {
    return await readS3Object(bucket, key, Number.MAX_SAFE_INTEGER);
  } catch (error) {
    if (status(error) === 404) throw new Gone(key);
    throw error;
  }
}

async function readCurrent(bucket: Bucket): Promise<Applied | undefined> {
  try {
    const { bytes, ETag } = await get(bucket, CURRENT);
    return { record: JSON.parse(bytes.toString()), etag: ETag };
  } catch (error) {
    if (error instanceof Gone) return undefined;
    throw error;
  }
}

interface Upload {
  key: string;
  size: number;
  /** The bytes, or the file that holds them. */
  from: Uint8Array | string;
}

/** Uploads under a name that must be new. A name that is taken must hold as many bytes. */
async function create({ client, target }: Bucket, { key, size, from }: Upload) {
  const to = target(key);
  const body = (start: number, end: number) =>
    typeof from !== "string"
      ? from
      : end > start
        ? createReadStream(from, { start, end: end - 1 })
        : "";
  const there = async () => {
    try {
      return (await client.send(new HeadObjectCommand(to))).ContentLength;
    } catch (error) {
      if (status(error) === 404) return undefined;
      throw error;
    }
  };
  const same = (found: number | undefined) => {
    if (found !== size)
      throw new GroveIndexError("conflict", `The bucket holds another file under the name ${key}.`);
  };
  try {
    if (size <= PART) {
      const put = { ...to, Body: body(0, size), ContentLength: size, IfNoneMatch: "*" };
      return void (await client.send(new PutObjectCommand(put)));
    }
    // Parts are sent before the name is checked, so a large file that is there is not sent again.
    const found = await there();
    if (found !== undefined) return same(found);
    const { UploadId } = await client.send(new CreateMultipartUploadCommand(to));
    const Parts: { ETag?: string; PartNumber: number }[] = [];
    for (let start = 0; start < size; start += PART) {
      const end = Math.min(size, start + PART);
      const PartNumber = Parts.length + 1;
      const part = {
        ...to,
        UploadId,
        PartNumber,
        Body: body(start, end),
        ContentLength: end - start,
      };
      Parts.push({ ETag: (await client.send(new UploadPartCommand(part))).ETag, PartNumber });
    }
    const all = { ...to, UploadId, MultipartUpload: { Parts }, IfNoneMatch: "*" };
    await client.send(new CompleteMultipartUploadCommand(all));
  } catch (error) {
    if (!refused(error)) throw error;
    same(await there());
  }
}

/** Downloads a file beside its place, checks its size, syncs it and moves it into place. */
async function download({ client, target }: Bucket, key: string, path: string, size?: number) {
  await mkdir(dirname(path), { recursive: true });
  try {
    const { Body, ContentLength } = await client.send(new GetObjectCommand(target(key)));
    await pipeline(Body as Readable, createWriteStream(`${path}.part`, { flush: true }));
    const got = (await stat(`${path}.part`)).size;
    if (got !== ContentLength || (size !== undefined && got !== size))
      throw new GroveIndexError("unavailable", `The download of ${key} was cut short.`);
  } catch (error) {
    if (status(error) === 404) throw new Gone(key);
    throw error;
  }
  await rename(`${path}.part`, path);
}

/**
 * Sends one swap of `current` until what happened is certain, and answers what `current` then
 * holds. A reply alone is trusted only when it is a success. After any other, `current` is read:
 * our record there means the swap landed; another record means it was refused; the record we meant
 * to replace proves nothing, because the swap can still land, so it is sent again.
 */
async function swap(
  bucket: Bucket,
  body: string,
  etag: string | undefined,
  closed?: AbortSignal,
): Promise<{ landed: boolean; now?: Applied }> {
  for (let pause = 100; ; pause = Math.min(pause * 2, RETRY_MAX_MS)) {
    try {
      // Always one plain PUT: a multipart upload gets another kind of tag.
      const put = { ...bucket.target(CURRENT), Body: body, ContentType: "application/json" };
      const condition = etag ? { IfMatch: etag } : { IfNoneMatch: "*" };
      const sent = await bucket.client.send(new PutObjectCommand({ ...put, ...condition }), {
        abortSignal: AbortSignal.any([
          AbortSignal.timeout(REQUEST_MS),
          ...(closed ? [closed] : []),
        ]),
      });
      if (sent.ETag) return { landed: true, now: { record: JSON.parse(body), etag: sent.ETag } };
    } catch {
      closed?.throwIfAborted();
    }
    const now = await readCurrent(bucket);
    if (now && JSON.stringify(now.record) === body) return { landed: true, now };
    if (now?.etag !== etag) return { landed: false, now };
    await sleep(pause, undefined, { signal: closed });
  }
}

/**
 * Refuses a bucket that accepts a write's condition and ignores it: writes an object, then tries to
 * replace it under a wrong tag and to create it again.
 */
export async function probe(bucket: Bucket) {
  const key = `probe/${randomUUID()}`;
  const put = (Body: string, condition: { IfMatch?: string; IfNoneMatch?: string }) =>
    bucket.client.send(new PutObjectCommand({ ...bucket.target(key), Body, ...condition }));
  const accepted = async (condition: { IfMatch?: string; IfNoneMatch?: string }) => {
    try {
      await put("2", condition);
      return true;
    } catch (error) {
      if (refused(error)) return false;
      throw error;
    }
  };
  await put("1", { IfNoneMatch: "*" });
  const ignored =
    (await accepted({ IfMatch: `"${"0".repeat(32)}"` })) || (await accepted({ IfNoneMatch: "*" }));
  await dropS3Object(bucket, key);
  if (ignored)
    throw new GroveIndexError(
      "store_settings_invalid",
      "This bucket accepts a conditional write and ignores the condition, so it cannot hold an index's copy.",
      { hint: "Use a bucket that honours If-Match and If-None-Match on PutObject." },
    );
}

/** Every file a record names but its queue files, which only the ledger's rows name. */
async function namesOf(bucket: Bucket, { tables, ledger }: Current): Promise<Set<string>> {
  const names = new Set([ledger.base]);
  for (let n = 1; n <= ledger.changes; n++) names.add(`${ledger.base}.${n}`);
  await each(Object.values(tables), async (key) => {
    names.add(key);
    const table = key.slice(0, key.indexOf("/"));
    for (const { path } of manifestFiles((await get(bucket, key)).bytes).files)
      names.add(`${table}/${path}`);
  });
  return names;
}

/** The newest manifest file of a table folder, or nothing when it has none. */
async function newest(tableDir: string): Promise<string | undefined> {
  const names = await readdir(join(tableDir, "_versions")).catch(() => []);
  // LanceDB names a manifest by its version, or by the largest 64-bit number less its version.
  const version = (name: string) => {
    const n = BigInt(name.slice(0, -".manifest".length));
    return name.length === 29 ? 2n ** 64n - 1n - n : n;
  };
  const found = names.filter((name) => /^\d+\.manifest$/.test(name));
  return found.sort((a, b) => (version(a) < version(b) ? -1 : 1)).at(-1);
}

export interface BucketCopyOptions {
  /** The index folder. */
  dir: string;
  ledger: Ledger;
  bucket: Bucket;
  /** The format number of the index. */
  format: number;
  /** The first pause before a failed publish is tried again. */
  retryMs?: number;
}

/** The publishing side of a folder's copy: publish and tidy, one at a time across every program. */
export class BucketCopy {
  /** Why the last publish failed, while it is being tried again. */
  failure?: unknown;
  private last?: Applied & { names: Set<string> };
  private waiting?: PromiseWithResolvers<void>;
  private running = false;
  private newBase = false;
  private readonly closed = new AbortController();

  private readonly options: BucketCopyOptions;

  private constructor(options: BucketCopyOptions) {
    this.options = options;
  }

  /** Checks that the bucket honours a write's condition, and refuses it otherwise. */
  static async open(options: BucketCopyOptions): Promise<BucketCopy> {
    await probe(options.bucket);
    return new BucketCopy(options);
  }

  /** Stops trying. A publish that has not landed fails. */
  close() {
    this.closed.abort(new GroveIndexError("unavailable", "The copy was closed."));
  }

  /**
   * Publishes everything committed before the call, and answers when the swap that holds it has
   * landed. Calls made together share one swap, and nothing is sent when nothing is unpublished. A
   * failure that can pass is tried again on a timer with growing pauses, with no further call.
   * Fails when the folder was replaced, or a table cannot be copied. `base` asks for a new ledger
   * base, as an erased removal needs: a change file can hold the removed id.
   */
  publish({ base = false }: { base?: boolean } = {}): Promise<void> {
    this.newBase ||= base;
    this.waiting ??= Promise.withResolvers();
    const { promise } = this.waiting;
    if (!this.running) void this.run();
    return promise;
  }

  private async run() {
    this.running = true;
    for (let pause = this.options.retryMs ?? RETRY_MS; this.waiting; ) {
      const callers = this.waiting;
      this.waiting = undefined;
      try {
        this.closed.signal.throwIfAborted();
        await this.locked(() => this.attempt());
        this.failure = undefined;
        callers.resolve();
        pause = this.options.retryMs ?? RETRY_MS;
      } catch (error) {
        const passes =
          !(error instanceof GroveIndexError) ||
          ["unavailable", "store_locked"].includes(error.code);
        if (this.closed.signal.aborted || !passes) {
          callers.reject(this.closed.signal.aborted ? this.closed.signal.reason : error);
          continue;
        }
        // The same callers wait for the next try, with any that came meanwhile.
        this.failure = error;
        const later = this.waiting as PromiseWithResolvers<void> | undefined;
        later?.promise.then(callers.resolve, callers.reject);
        this.waiting = later ?? callers;
        await sleep(pause, undefined, { signal: this.closed.signal }).catch(() => {});
        pause = Math.min(pause * 2, RETRY_MAX_MS);
      }
    }
    this.running = false;
  }

  private async locked<T>(work: () => Promise<T>): Promise<T> {
    const held = await lock(this.options.dir, "publish", { signal: this.closed.signal });
    try {
      return await work();
    } finally {
      held.release();
    }
  }

  /** The record this folder last landed, read again when another program of the folder swapped. */
  private async load() {
    const { ledger, bucket } = this.options;
    const marks = ledger.marks();
    if (this.last && this.last.record.mark === marks.landed) return this.last;
    this.last = undefined;
    const now = await readCurrent(bucket);
    if (!now) {
      if (marks.landed) throw new Replaced();
      return undefined;
    }
    // A swap that was being sent when the program was killed has landed.
    if (marks.sending && now.record.mark === marks.sending) this.landed(now.record, []);
    else if (now.record.mark !== marks.landed) throw new Replaced();
    this.last = { ...now, names: await namesOf(bucket, now.record) };
    return this.last;
  }

  /** Records a landed swap in one transaction: its mark, the changes it held, and what it unnamed. */
  private landed(record: Current, garbage: string[]) {
    const { ledger } = this.options;
    ledger.write(() => {
      ledger.mark("landed", record.mark);
      ledger.mark("sending", undefined);
      ledger.published(record.ledger.through ?? 0);
      ledger.toDelete(garbage);
    });
  }

  private async attempt(): Promise<void> {
    const { dir, ledger, bucket, format } = this.options;
    const last = await this.load();
    const marks = ledger.marks();
    const id = randomUUID();
    // A mark still being sent is kept, so that a swap sent before a kill is known if it lands.
    const mark = marks.sending ?? id;
    const names = new Set<string>();
    const uploads: Upload[] = [];

    // The ledger first, the tables after: a table may then be newer than the ledger, never older.
    const old = last?.record.ledger;
    const snapshot = ledger.write(() => ({ rows: ledger.outbox(), files: ledger.files() }));
    const bytes = snapshot.rows.reduce((sum, { changes }) => sum + changes.length, 0);
    const cut =
      this.newBase ||
      old?.through === undefined ||
      old.layout !== LAYOUT ||
      (bytes > 0 && old.grown + bytes >= old.size);
    let files = snapshot.files;
    let copy: Current["ledger"];
    if (cut || !old) {
      // The outbox fills from the first mark on, so the mark is set before the base is cut.
      if (!marks.sending) ledger.mark("sending", mark);
      const path = join(dir, `ledger.base-${id}`);
      try {
        const through = ledger.base(path);
        const base = new DatabaseSync(path, { readOnly: true });
        files = base
          .prepare(WAITING_FILES)
          .all()
          .map(({ file }) => String(file));
        base.close();
        const { size } = await stat(path);
        const none = { grown: 0, changes: 0, chain: "" };
        copy = { base: `ledger/${id}.base`, size, ...none, layout: LAYOUT, through };
        await create(bucket, { key: copy.base, size, from: path });
      } finally {
        await rm(path, { force: true });
      }
    } else {
      copy = { ...old, grown: old.grown + bytes, changes: old.changes + snapshot.rows.length };
      copy.through = snapshot.rows.at(-1)?.n ?? old.through;
      copy.chain = snapshot.rows.reduce((chain, { changes }) => chained(chain, changes), old.chain);
      for (const [i, { changes }] of snapshot.rows.entries())
        uploads.push({
          key: `${old.base}.${old.changes + i + 1}`,
          size: changes.length,
          from: changes,
        });
    }
    names.add(copy.base);
    for (let n = 1; n <= copy.changes; n++) names.add(`${copy.base}.${n}`);
    for (const file of files) {
      names.add(file);
      if (!last?.names.has(file))
        uploads.push({
          key: file,
          size: (await stat(join(dir, file))).size,
          from: join(dir, file),
        });
    }

    const tables: Record<string, string> = {};
    let changed = false;
    for (const folder of (await readdir(dir)).filter((name) => name.endsWith(".lance")).sort()) {
      const manifest = await newest(join(dir, folder));
      if (!manifest) continue;
      const table = folder.slice(0, -".lance".length);
      const published = last?.record.tables[table];
      if (published?.startsWith(`${folder}/_versions/${manifest}.`)) {
        tables[table] = published;
        for (const name of last!.names) if (name.startsWith(`${folder}/`)) names.add(name);
        continue;
      }
      changed = true;
      const content = await readFile(join(dir, folder, "_versions", manifest));
      for (const { path } of manifestFiles(content).files) {
        const name = `${folder}/${path}`;
        names.add(name);
        if (!last?.names.has(name))
          uploads.push({
            key: name,
            size: (await stat(join(dir, name))).size,
            from: join(dir, name),
          });
      }
      tables[table] = `${folder}/_versions/${manifest}.${id}`;
      names.add(tables[table]);
      uploads.push({ key: tables[table], size: content.length, from: content });
    }
    changed ||= Object.keys(last?.record.tables ?? {}).some((table) => !tables[table]);
    // An idle folder is silent.
    if (!cut && old && !snapshot.rows.length && !changed && !marks.sending) return;

    if (!marks.sending) ledger.mark("sending", mark);
    await each(uploads, (upload) => create(bucket, upload));
    const record: Current = { ...last?.record, format, mark, tables, ledger: copy };
    const { landed, now } = await swap(
      bucket,
      JSON.stringify(record),
      last?.etag,
      this.closed.signal,
    );
    if (!landed) {
      if (!now || now.record.mark !== marks.sending) throw new Replaced();
      // The swap a killed program was sending landed after this one read `current`.
      this.landed(now.record, []);
      this.last = undefined;
      return this.attempt();
    }
    // Only now is the reply certain: what the old record named and the new one does not can
    // never be named again.
    this.landed(
      record,
      [...(last?.names ?? [])].filter((name) => !names.has(name)),
    );
    this.last = { record, etag: now!.etag, names };
    this.newBase = false;
    // The publish is done. What a failed delete leaves stays listed for the next one, or for tidy.
    await this.sweep().catch(() => {});
  }

  /** Deletes the files listed for deletion. Called only where this folder is known to be the writer. */
  private async sweep() {
    const { ledger, bucket } = this.options;
    const names = ledger.deletes();
    await each(names, (name) => dropS3Object(bucket, name));
    ledger.deleted(names);
  }

  /**
   * Deletes what nothing names: this folder's own garbage, the files a replaced server or a failed
   * publish left, and unfinished multipart uploads. The bucket is listed first and `current` read
   * after; only what was in the list is deleted, and only if `current` is this folder's last swap
   * with nothing unpublished and no swap in doubt. Otherwise nothing is deleted.
   */
  async tidy(): Promise<void> {
    const { ledger, bucket } = this.options;
    await this.locked(async () => {
      // With an empty outbox, the queue files the ledger names are those the published one names.
      const [marks, unpublished, queue] = ledger.write(
        () => [ledger.marks(), ledger.outbox().length, ledger.files()] as const,
      );
      if (!marks.landed || marks.sending || unpublished) return;
      const listed: string[] = [];
      for await (const { key } of listS3Objects(bucket, "")) listed.push(key);
      const { Bucket, Key: Prefix } = bucket.target("");
      const uploads: { Key: string; UploadId: string }[] = [];
      for (let at: { KeyMarker?: string; UploadIdMarker?: string } | undefined = {}; at; ) {
        const page: ListMultipartUploadsCommandOutput = await bucket.client.send(
          new ListMultipartUploadsCommand({ Bucket, Prefix, ...at }),
        );
        for (const { Key, UploadId } of page.Uploads ?? [])
          if (Key && UploadId) uploads.push({ Key, UploadId });
        at = page.IsTruncated
          ? { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker }
          : undefined;
      }
      const now = await readCurrent(bucket);
      if (now?.record.mark !== marks.landed) return;
      const named = new Set([CURRENT, ...queue, ...(await namesOf(bucket, now.record))]);
      await each(
        listed.filter((key) => !named.has(key)),
        (key) => dropS3Object(bucket, key),
      );
      // Uploads and tidy share the publish lock, so no upload of this folder is running.
      await each(uploads, (upload) =>
        bucket.client.send(new AbortMultipartUploadCommand({ Bucket, ...upload })),
      );
      await this.sweep();
    });
  }
}

/**
 * Fails when a program has the ledger of the folder `dir` open. Every open ledger holds a shared
 * lock on its file, so SQLite refuses to take the file for itself. The file is only ever opened by
 * SQLite: closing a handle of another kind would drop this process's own locks on it.
 */
function unopened(dir: string) {
  if (!existsSync(join(dir, "ledger.db"))) return;
  const db = new DatabaseSync(join(dir, "ledger.db"), { timeout: 0 });
  try {
    db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; ROLLBACK");
  } catch (error) {
    throw new GroveIndexError(
      "store_locked",
      `A program has the index folder ${dir} open, so it cannot be restored.`,
      { hint: "Stop every program that uses the folder, then restore it.", cause: error },
    );
  } finally {
    db.close();
  }
}

/** The record of a copy this version can read. */
function readable(now: Applied | undefined, format: number): Applied {
  if (!now)
    throw new GroveIndexError(
      "not_found",
      "The bucket holds no copy of an index: it has no `current`.",
    );
  if (now.record.format !== format)
    throw new GroveIndexError(
      "index_format_unsupported",
      `The copy in the bucket has format ${now.record.format}; this version reads format ${format}.`,
    );
  return now;
}

/**
 * Makes the folder `dir` what `current` names, whatever it held: downloads what is missing, puts
 * each manifest back under its LanceDB name, deletes table files that are not named, and builds the
 * ledger from its base and change files. `ledger.db` is moved into place last: a folder without it
 * is not complete, and is restored again. With `mark`, the folder becomes the writer whose swap
 * carried that mark, and the restore fails when `current` no longer carries it. Answers the record
 * it applied.
 *
 * The folder's ledger is replaced, so no program may have the folder open, this one included. That
 * is checked at the start and refused with `store_locked`; a program that opens the folder during
 * the restore is not seen, and the caller keeps it out.
 */
export async function restore(
  bucket: Bucket,
  dir: string,
  { format, mark }: { format: number; mark?: string },
): Promise<Applied> {
  await mkdir(dir, { recursive: true });
  unopened(dir);
  for (const suffix of ["", "-wal", "-shm"])
    await rm(join(dir, `ledger.db${suffix}`), { force: true });
  for (let before: string | undefined; ; ) {
    const now = readable(await readCurrent(bucket), format);
    if (mark && now.record.mark !== mark) throw new Replaced();
    try {
      await fill(bucket, dir, now.record, mark);
      return now;
    } catch (error) {
      // A file is gone: the writer published again and tidied. Go on from the new record, keeping
      // the files that are still named. The same record again means the copy itself lacks a file.
      if (!(error instanceof Gone)) throw error;
      if (before === now.etag)
        throw new GroveIndexError(
          "store_corrupt",
          `The copy in the bucket lacks ${error.message}.`,
        );
      before = now.etag;
    }
  }
}

async function fill(bucket: Bucket, dir: string, record: Current, mark: string | undefined) {
  const wanted = new Map<string, number | undefined>();
  const manifests = new Map<string, Buffer>();
  await each(Object.values(record.tables), async (key) => {
    const { bytes } = await get(bucket, key);
    const folder = key.slice(0, key.indexOf("/"));
    for (const { path, size } of manifestFiles(bytes).files) wanted.set(`${folder}/${path}`, size);
    manifests.set(key.slice(0, key.lastIndexOf(".")), bytes);
  });

  const { base, size, changes, layout, chain } = record.ledger;
  const unfit = (why: string) =>
    new GroveIndexError("store_corrupt", `The ledger's copy in the bucket cannot be used: ${why}.`);
  const part = join(dir, "ledger.db.part");
  await rm(part, { force: true });
  await download(bucket, base, part, size);
  const files: Buffer[] = [];
  await each(Array(changes).keys(), async (i) => {
    files[i] = (await get(bucket, `${base}.${i + 1}`)).bytes;
  });
  // Applying a change file answers true also when its table is missing, or the file before it
  // was left out. So the base's tables, and the number, order and bytes of the files, are checked.
  if (layout !== LAYOUT) throw unfit("its tables are not those of this version");
  if (files.reduce(chained, "") !== chain)
    throw unfit("its change files are not the ones that were published, in their order");
  const db = new DatabaseSync(part);
  try {
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
    const held = Object.fromEntries(tables.map(({ name, sql }) => [name, sql]));
    const copied = Object.entries(COPIED).map(([name, columns]) => [
      name,
      `CREATE TABLE ${name}(${columns})`,
    ]);
    if (JSON.stringify(Object.entries(held).sort()) !== JSON.stringify(copied.sort()))
      throw unfit("its base does not hold this version's tables");
    for (const [i, file] of files.entries())
      if (!db.applyChangeset(file)) throw unfit(`change file ${i + 1} does not fit its base`);
    for (const { file } of db.prepare(WAITING_FILES).all()) wanted.set(String(file), undefined);
    if (mark) {
      db.exec(`CREATE TABLE marks(${LOCAL.marks})`);
      db.prepare("INSERT INTO marks VALUES ('landed', ?)").run(mark);
    }
  } finally {
    db.close();
  }

  // A file that is there is whole: a download is moved into place only when it is complete.
  await each(wanted, async ([path, size]) => {
    const has = await stat(join(dir, path)).then(
      (found) => found.size,
      () => undefined,
    );
    if (has === undefined || (size !== undefined && has !== size))
      await download(bucket, path, join(dir, path), size);
  });
  for (const [path, bytes] of manifests) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), bytes, { flush: true });
  }
  for (const folder of (await readdir(dir)).filter((name) => name.endsWith(".lance"))) {
    if (!record.tables[folder.slice(0, -".lance".length)]) {
      await rm(join(dir, folder), { recursive: true });
      continue;
    }
    for (const entry of await readdir(join(dir, folder), {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = join(entry.parentPath, entry.name)
        .slice(dir.length + 1)
        .replaceAll("\\", "/");
      if (entry.isFile() && !wanted.has(path) && !manifests.has(path)) await rm(join(dir, path));
    }
  }
  await rename(part, join(dir, "ledger.db"));
}

/**
 * Makes the folder `dir` the writer of the copy. The swap comes first and changes nothing but the
 * mark: it fences the writer before, whose swaps are refused from then on. Without `applied` this
 * is the unplanned start: `current` is read, swapped, and the folder restored from it. With
 * `applied`, what a restore of this folder answered, it is the planned handover: the swap goes out
 * under that record's tag, never a fresh read, so it is refused when the writer published since.
 * Answers nothing when another server's swap won; a handover then restores again and asks again.
 */
export async function adopt(
  bucket: Bucket,
  dir: string,
  { format, applied }: { format: number; applied?: Applied },
): Promise<Applied | undefined> {
  const from = readable(applied ?? (await readCurrent(bucket)), format);
  const mark = randomUUID();
  // The changes after the base came from another folder, so this one cuts its own base first.
  const { through: _, ...copy } = from.record.ledger;
  const { landed, now } = await swap(
    bucket,
    JSON.stringify({ ...from.record, mark, ledger: copy }),
    from.etag,
  );
  if (!landed) return undefined;
  if (!applied) return restore(bucket, dir, { format, mark });
  const ledger = new Ledger(dir);
  try {
    ledger.mark("landed", mark);
  } finally {
    ledger.close();
  }
  return now;
}
