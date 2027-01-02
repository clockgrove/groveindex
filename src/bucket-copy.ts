/**
 * The copy of one index folder in a bucket. Files go up under names that never replace another;
 * then one small record, `current`, is changed to name them, and only if nobody changed it since it
 * was read. That swap decides which folder may write. No clock decides what is safe, and no listing
 * decides what is current.
 *
 * The S3 client checks the bytes: it sends a checksum with every upload, which the bucket verifies,
 * and it verifies every download against the checksum the bucket returns. On top of that a download
 * is checked for its length, a table file for the size its manifest gives, and the ledger's base
 * for the hash in `current`.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  existsSync,
  linkSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable, Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { crc32 } from "node:zlib";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { z } from "zod";
import { syncFolders } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import { FOLDER_FORMAT_VERSION, FOLLOWING, readsFormat } from "./index-format.ts";
import { manifestFiles, newest, versionOf } from "./lance-files.ts";
import { BESIDE, COPIED, Ledger, LEDGERS_READ, LOCAL, WAITING_FILES } from "./ledger.ts";
import { type Held, lock, ownFolder, tryLock } from "./ledger-lock.ts";
import {
  BucketTimeout,
  connectionLoss,
  dropS3Object,
  dropS3Upload,
  listS3Objects,
  listS3Uploads,
  readS3Object,
  repeatable,
  retryDropped,
  type S3Upload,
  TooLarge,
} from "./s3-request.ts";
import { PartsAhead } from "./parts-copy.ts";
import type { Restored } from "./contract/backup.ts";
import type { Removal } from "./removal.ts";
import { slots } from "./several.ts";
import type { CopiedKind, OnPublished, Published } from "./telemetry.ts";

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
  /** The index's own id, which every folder that takes the copy over keeps. */
  index?: string;
  /** What a version must know of to use this copy. One that does not refuses it. */
  needs?: string[];
  /** Where the other servers of an index with `TAKE_OVER` reach the one that writes it. */
  writer?: string;
  /** For each table, the name of the manifest of its published version. */
  tables: Record<string, string>;
  ledger: {
    base: string;
    /** The bytes of the base, its SHA-256, and the bytes of the change files after it. */
    size: number;
    hash: string;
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
  /**
   * The erasures recorded between the cut of the ledger here and the last read of the tables: the
   * tables may lack their rows, and the ledger does not know of them. A folder restored from the
   * copy gets them in its ledger. Absent when there are none. They name documents by id and
   * vectors by fingerprint, as the ledger does.
   */
  erasures?: Removal[];
  /** The last restore of a snapshot. Every table is another one than before it. */
  restored?: Restored;
}

/** After one of the documents it names was removed, by the mark `forget` of the ledger. */
const withoutIds = ({ notInIt, cancelled, ...restored }: Restored): Restored => ({
  ...restored,
  notInIt: { count: notInIt.count },
  cancelled: { count: cancelled.count },
});

/** A record of `current` and the tag it was read or written under. */
export interface Applied {
  record: Current;
  etag: string;
}

/** `current` carries the mark of another folder, or is gone: this folder no longer writes the copy. */
export class Replaced extends GroveIndexError {
  constructor() {
    super("conflict", "Another server has taken over this index's copy in the bucket.", {
      hint: "This folder no longer publishes. Stop this server. Its saves since its last publish are in no other place.",
    });
  }
}

/**
 * In `needs` where a second server takes the copy over by itself once `current` stands still: its
 * writer changes `current` at least every `PULSE_MS` while it can save.
 */
export const TAKE_OVER = "take-over";
/** How a server writes an index whose servers take over by themselves, and where others reach it. */
export interface Writing {
  url?: string;
}
export const takesOver = ({ needs }: Current): boolean => needs?.includes(TAKE_OVER) ?? false;

/** The record with the setting of the folder that writes it. */
function written(record: Current, as: Writing | undefined): Current {
  const { needs: _needs, writer: _writer, ...rest } = record;
  return as ? { ...rest, needs: [TAKE_OVER], ...(as.url && { writer: as.url }) } : rest;
}

/** A file that `current` named is gone: the writer published again and tidied. */
export class Gone extends Error {}
/** A file of the folder was deleted before the publish had linked it: the folder has moved on. */
class Moved extends Error {}

const CURRENT = "current";
/**
 * Beside the copy from when a server found its folder damaged until a start has restored it and
 * found it whole. It is kept here because a disk may not outlive its server. No file of a copy has
 * this name, so nothing that tidies the bucket deletes it.
 */
const REPAIR = "repair";
/** The names a copy gives its objects: table files, the ledger's files, queue files and probes. */
export const OWN = /^(?:[^/]+\.lance|ledger|queue|probe)\//;
/**
 * In a place that held nothing, from before the first publish until it has landed. The files there
 * are then of first publishes alone. It goes with the first landed publish of any program after it,
 * so a copy whose record was lost is not taken for one.
 */
export const FIRST = "probe/first";
/** The forms of the names that a copy gives: no part of one is empty, `.` or `..`. */
const FILE = /^[\w-][\w.-]*$/;
const PATH = /^[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/;
const MANIFEST = /^\d+\.manifest\.[\w.-]+$/;

/**
 * Answers a file's name as a bucket gave it, once it is one that a copy writes in `folder`. Every
 * such name comes through here before it is joined to a folder of this machine.
 */
function nameIn(folder: string, name: string, form = FILE): string {
  if (
    PATH.test(folder) &&
    name.startsWith(`${folder}/`) &&
    form.test(name.slice(folder.length + 1))
  )
    return name;
  throw new GroveIndexError(
    "store_corrupt",
    "The copy in the bucket names a file by a name that no copy gives.",
  );
}

/** The same for a name in any of a copy's folders. */
export function copyName(name: string): string {
  const folder = OWN.test(name) ? name.slice(0, name.indexOf("/")) : "";
  return nameIn(folder, name, PATH);
}

/** The files that a table's manifest lists, by their names in the copy, which has it under `key`. */
export function filesOf(key: string, manifest: Buffer) {
  const folder = key.slice(0, key.indexOf("/"));
  return manifestFiles(manifest).files.map(({ path, size }) => ({
    path: nameIn(folder, `${folder}/${path}`, PATH),
    size,
  }));
}

/** The folder inside the index folder that holds a running publish's links. */
const STAGING = "publishing";
const layoutOf = (tables: Readonly<Record<string, string>>) =>
  createHash("sha256").update(JSON.stringify(tables)).digest("hex").slice(0, 16);
const LAYOUT = layoutOf(COPIED);
/** The copied tables of each ledger this version reads, by layout. */
const LAYOUTS_READ = new Map(LEDGERS_READ.map((tables) => [layoutOf(tables), tables]));
/** The hash of the change files so far, with one more. */
const chained = (chain: string, changes: Uint8Array) =>
  createHash("sha256").update(chain).update(changes).digest("hex");
/** Requests at once: well below the 50 connections the S3 client keeps, so searches get through. */
const PARALLEL = 16;
/**
 * The most bytes of `current`, of the record of an index's snapshots and of a table's manifest,
 * which are read into memory whole. All three are small at 1,000,000 documents too:
 *
 * - `current` takes a few KB, however large the index is. What can add to it is the documents that
 *   are removed while one publish reads the tables, about 300 bytes each: there is room for 200,000.
 * - The record of the snapshots takes about 300 bytes for each snapshot.
 * - A manifest takes about 100 bytes and 2 for each column for every file of its table. There is
 *   room for 300,000 files, and the upkeep merges a table's files into far fewer.
 */
const RECORD_BYTES = 64 * 2 ** 20;
/** A larger file goes up in parts of this size, each read from disk as it is sent. */
const PART = 64 * 2 ** 20;
/** A download is written to disk in pieces of this size: one call for each 16 KB of the network costs more. */
const PIECE = 2 ** 20;
/** How long a request for `current` may take before its reply counts as lost. */
const REQUEST_MS = 5_000;
/** How long a transfer may go without moving a byte before it is ended. */
export const STALL_MS = 60_000;
/** The longest a writer that can save leaves `current` as it is, where `TAKE_OVER` is set. */
export const PULSE_MS = 5_000;
/** How often a writer whose publish failed looks whether the next try has sent something. */
const MOVED_MS = 500;
/**
 * The same for an upload of at most `SMALL` bytes, which are all handed over at once. A larger one
 * can still be on its way, or the bucket be putting its parts together, when nothing moves here.
 */
const SMALL_STALL_MS = 15_000;
const SMALL = 256 * 1024;
/** The first pause before a failed publish or delete is tried again, and the longest. Each pause doubles. */
const RETRY_MS = 1_000;
const RETRY_MAX_MS = 300_000;
/**
 * How long a probe is left alone: longer than any start takes, and than this machine's clock can be
 * off from the bucket's, which refuses requests from a clock that is minutes off.
 */
const PROBE_MS = 3_600_000;

const status = (error: unknown) =>
  error instanceof S3ServiceException ? error.$metadata.httpStatusCode : undefined;
const refused = (error: unknown) => [409, 412].includes(status(error) ?? 0);
const code = (error: unknown) => (error as { code?: unknown } | undefined)?.code;

export type Slot = ReturnType<typeof slots>;

/**
 * Does `work` for every item and answers when all of it has ended. The first failure stops the
 * rest through the signal each gets, and is the one thrown.
 */
export async function each<T>(
  items: Iterable<T>,
  work: (item: T, stop: AbortSignal) => Promise<unknown>,
  closed?: AbortSignal,
) {
  const failed = new AbortController();
  const stop = closed ? AbortSignal.any([closed, failed.signal]) : failed.signal;
  let first: { error: unknown } | undefined;
  await Promise.all(
    [...items].map(async (item) => {
      try {
        stop.throwIfAborted();
        await work(item, stop);
      } catch (error) {
        first ??= { error };
        failed.abort(error);
      }
    }),
  );
  if (first) throw first.error;
}

/**
 * Runs one transfer under a signal that ends it when the copy is closed, or when no byte has moved
 * for `stallMs`; `moved` is called for every piece that did.
 */
async function transfer<T>(
  closed: AbortSignal | undefined,
  work: (signal: AbortSignal, moved: () => void, received: () => void) => Promise<T>,
  stallMs = STALL_MS,
  onStall = () => new GroveIndexError("unavailable", "A transfer with the bucket stalled."),
): Promise<T> {
  const stalled = new AbortController();
  const timer = setTimeout(() => stalled.abort(onStall()), stallMs);
  const signal = closed ? AbortSignal.any([closed, stalled.signal]) : stalled.signal;
  try {
    signal.throwIfAborted();
    return await work(
      signal,
      () => timer.refresh(),
      () => clearTimeout(timer),
    );
  } catch (error) {
    throw signal.aborted ? signal.reason : error;
  } finally {
    clearTimeout(timer);
  }
}

/** Start the body and all its checks afresh after a stall or a lost connection. Only the idle time is bounded. */
function readTransfer<T>(
  closed: AbortSignal | undefined,
  stallMs: number,
  work: (signal: AbortSignal, moved: () => void, received: () => void) => Promise<T>,
) {
  let lost: GroveIndexError | undefined;
  return retryDropped(async () => {
    try {
      return await transfer(closed, work, stallMs, () => new BucketTimeout());
    } catch (error) {
      if (closed?.aborted) throw error;
      // A later stall must not hide a broken connection when the tries run out.
      if (error instanceof BucketTimeout) throw lost ?? error;
      lost = connectionLoss(error);
      throw lost ?? error;
    }
  }, closed);
}

const cut = (key: string) =>
  new GroveIndexError("unavailable", `The download of ${key} was cut short.`);

/** Reads a small file of the copy into memory. One of more than `most` bytes is not read. */
export async function get(
  bucket: Bucket,
  key: string,
  closed?: AbortSignal,
  most: number = RECORD_BYTES,
) {
  return readTransfer(closed, REQUEST_MS, async (abortSignal, moved) => {
    try {
      const sent = await bucket.client.send(new GetObjectCommand(bucket.target(key)), {
        abortSignal,
      });
      if ((sent.ContentLength ?? 0) > most) {
        (sent.Body as Readable).destroy();
        throw new GroveIndexError(
          "store_corrupt",
          "The copy in the bucket has a record that is larger than any that a copy writes.",
        );
      }
      const chunks: Buffer[] = [];
      const kept = new Writable({
        write(chunk, _encoding, done) {
          moved();
          chunks.push(chunk);
          done();
        },
      });
      await pipeline(sent.Body as Readable, kept, { signal: abortSignal });
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== sent.ContentLength) throw cut(key);
      return bytes;
    } catch (error) {
      if (status(error) === 404) throw new Gone(key);
      throw error;
    }
  });
}

/**
 * The checksum S3 gives an object that was sent in parts of `PART` bytes: the CRC32 of the parts'
 * CRC32s, and how many parts. The client checks no checksum of this kind, so a download does.
 */
function partsChecksum() {
  const crcs: number[] = [];
  let [crc, filled] = [0, 0];
  const bytes = (value: number) => {
    const four = Buffer.alloc(4);
    four.writeUInt32BE(value);
    return four;
  };
  return {
    add(chunk: Buffer) {
      for (let at = 0; at < chunk.length; ) {
        const take = Math.min(PART - filled, chunk.length - at);
        crc = crc32(chunk.subarray(at, at + take), crc);
        at += take;
        filled = (filled + take) % PART;
        if (!filled) crc = crcs.push(crc) * 0;
      }
    },
    done() {
      if (filled) crcs.push(crc);
      return `${bytes(crc32(Buffer.concat(crcs.map(bytes)))).toString("base64")}-${crcs.length}`;
    },
  };
}

/**
 * Downloads a file beside its place, checks its length and, where the bucket has the checksum of
 * an upload in parts, that checksum, syncs it and moves it into place.
 */
export async function download(
  bucket: Bucket,
  key: string,
  path: string,
  { size, closed }: { size?: number; closed?: AbortSignal } = {},
) {
  await mkdir(dirname(path), { recursive: true });
  const stallMs = size !== undefined && size <= SMALL ? REQUEST_MS : STALL_MS;
  await readTransfer(closed, stallMs, async (abortSignal, moved, received) => {
    try {
      const asked = new GetObjectCommand({ ...bucket.target(key), ChecksumMode: "ENABLED" });
      const sent = await bucket.client.send(asked, { abortSignal });
      const parts = partsChecksum();
      let [held, bytes]: [Buffer[], number] = [[], 0];
      const piece = () => {
        const whole = Buffer.concat(held, bytes);
        [held, bytes] = [[], 0];
        parts.add(whole);
        return whole;
      };
      const counted = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          moved();
          held.push(chunk);
          bytes += chunk.length;
          if (bytes < PIECE) done();
          else done(null, piece());
        },
        flush(done) {
          done(null, bytes ? piece() : undefined);
        },
      });
      const part = createWriteStream(`${path}.part`, { flush: true });
      const body = sent.Body as Readable;
      // Disk sync can outlast the network idle limit. Keep close cancellation active.
      body.once("end", received);
      await pipeline(body, counted, part, { signal: abortSignal });
      const got = (await stat(`${path}.part`)).size;
      if (got !== sent.ContentLength || (size !== undefined && got !== size)) throw cut(key);
      // Parts of another size give another count, and then only the length is checked.
      const [sum, found] = [sent.ChecksumCRC32 ?? "", parts.done()];
      if (sum.slice(sum.indexOf("-")) === found.slice(found.indexOf("-")) && sum !== found)
        throw new GroveIndexError(
          "unavailable",
          `The download of ${key} does not match the bucket's checksum.`,
        );
    } catch (error) {
      if (status(error) === 404) throw new Gone(key);
      throw error;
    }
  });
  await rename(`${path}.part`, path);
}

/** A record that is changed by a conditional write alone, and the tag it was read or written under. */
export interface Tagged<T> {
  record: T;
  etag: string;
}

const foreign = (key: string) =>
  new GroveIndexError(
    "store_settings_invalid",
    `The bucket holds a \`${key}\` object at this place that GroveIndex did not write.`,
    { hint: "Give a prefix that holds nothing else." },
  );

const count = z.int().min(0);
const some = z.looseObject({
  count,
  ids: z.array(z.looseObject({ collection: z.string(), id: z.string() })).optional(),
});
/** What this version reads of a `Current`. Other fields may be there. */
const SHAPE = z.looseObject({
  format: z.int(),
  mark: z.string(),
  index: z.string().optional(),
  needs: z.array(z.string()).optional(),
  writer: z.string().optional(),
  tables: z.record(z.string(), z.string()),
  ledger: z
    .looseObject({
      base: z.string(),
      size: count,
      hash: z.string(),
      grown: count,
      changes: count,
      layout: z.string(),
      chain: z.string(),
      through: count.optional(),
    })
    // No change file is empty.
    .refine(({ changes, grown }) => changes <= grown),
  erasures: z.array(z.looseObject({ id: z.string() })).optional(),
  restored: z.looseObject({ id: z.string(), notInIt: some, cancelled: some }).optional(),
});

/**
 * Answers a record as it was read, once it has the shape of one and names files as a copy does.
 * One of a later format can differ: that it cannot be read is then what is wrong.
 */
export function checked(record: unknown, unfit: () => GroveIndexError): Current {
  const { format } = (record ?? {}) as { format?: unknown };
  const later =
    typeof format === "number" && format > FOLDER_FORMAT_VERSION && !readsFormat(format);
  if (!SHAPE.safeParse(record).success)
    throw later ? unreadFormat(format, FOLDER_FORMAT_VERSION) : unfit();
  const current = record as Current;
  if (later) return current;
  for (const [table, key] of Object.entries(current.tables))
    nameIn(`${table}.lance/_versions`, key, MANIFEST);
  nameIn("ledger", current.ledger.base);
  return current;
}

/** `current` as the bucket holds it now, or nothing when it holds no copy. */
export async function readCurrent(
  bucket: Bucket,
  closed?: AbortSignal,
): Promise<Applied | undefined> {
  const now = await readRecord<unknown>(bucket, CURRENT, closed);
  return now && { ...now, record: checked(now.record, () => foreign(CURRENT)) };
}

/** The record under this name as the bucket holds it now, or nothing when it holds none. */
export async function readRecord<T>(
  bucket: Bucket,
  key: string,
  closed?: AbortSignal,
): Promise<Tagged<T> | undefined> {
  try {
    const { bytes, ETag } = await readS3Object(bucket, key, RECORD_BYTES, closed);
    return { record: JSON.parse(bytes.toString()), etag: ETag };
  } catch (error) {
    if (status(error) === 404) return undefined;
    if (error instanceof SyntaxError || error instanceof TooLarge) throw foreign(key);
    throw error;
  }
}

/** Asks the next start for a restore that takes no file of the folder for a good one. */
export async function askRepair(bucket: Bucket, table: string, closed?: AbortSignal) {
  const Body = JSON.stringify({ table, at: new Date().toISOString() });
  const put = new PutObjectCommand({ ...bucket.target(REPAIR), Body });
  await repeatable((abortSignal) => bucket.client.send(put, { abortSignal }), closed);
}

/** Says that no publish has landed in this place, which holds nothing. */
export async function putFirst(bucket: Bucket) {
  const put = new PutObjectCommand({ ...bucket.target(FIRST), Body: "" });
  await repeatable((abortSignal) => bucket.client.send(put, { abortSignal }));
}

/** Whether a repair was asked for and is not done. */
export async function repairAsked(bucket: Bucket): Promise<boolean> {
  const head = new HeadObjectCommand(bucket.target(REPAIR));
  try {
    await repeatable((abortSignal) => bucket.client.send(head, { abortSignal }));
    return true;
  } catch (error) {
    if (status(error) === 404) return false;
    throw error;
  }
}

export const repairDone = (bucket: Bucket) => dropS3Object(bucket, REPAIR);

interface Upload {
  key: string;
  size: number;
  /** The bytes, or the file that holds them. */
  from: Uint8Array | string;
}

/**
 * Sends the bytes from `start` to `end` of an upload as the body of one request. A file is opened
 * before the request is made, so a file that is gone fails this upload and nothing else.
 */
async function send<T>(
  { from }: Upload,
  start: number,
  end: number,
  closed: AbortSignal | undefined,
  request: (Body: Readable | string, abortSignal: AbortSignal) => Promise<T>,
): Promise<T> {
  const stallMs = end - start > SMALL ? STALL_MS : SMALL_STALL_MS;
  if (end === start) return transfer(closed, (abortSignal) => request("", abortSignal), stallMs);
  const handle = typeof from === "string" ? await open(from) : undefined;
  const source = handle
    ? handle.createReadStream({ start, end: end - 1, autoClose: false })
    : Readable.from([(from as Uint8Array).subarray(start, end)], { objectMode: false });
  const body = new Transform({
    transform(chunk, _encoding, done) {
      moved();
      done(null, chunk);
    },
  });
  let moved = () => {};
  // The client listens for no error on a body, and an error there would end the program. So a
  // read that fails ends the request through its signal, and a stopped transfer closes its
  // streams with no error.
  const unread = new AbortController();
  source.on("error", (error: Error) => unread.abort(error));
  body.on("error", () => {});
  source.pipe(body);
  try {
    return await transfer(
      closed ? AbortSignal.any([closed, unread.signal]) : unread.signal,
      (abortSignal, move) => {
        moved = move;
        return request(body, abortSignal);
      },
      stallMs,
    );
  } finally {
    source.unpipe(body);
    source.destroy();
    body.destroy();
    await handle?.close();
  }
}

/**
 * Uploads under a name that must be new. A name that is taken must hold as many bytes. With
 * `check`, an earlier try may have uploaded the file, so the name is looked at first. Answers
 * whether this call uploaded it: false when the file was there, also when only a refusal says so.
 */
export async function create(
  bucket: Bucket,
  upload: Upload,
  {
    slot,
    closed,
    check,
    sent: told,
  }: { slot: Slot; closed?: AbortSignal; check?: boolean; sent?: () => void },
): Promise<boolean> {
  const { client } = bucket;
  const { key, size } = upload;
  const to = bucket.target(key);
  const there = () =>
    slot(async () => {
      try {
        const head = new HeadObjectCommand(to);
        const found = await repeatable((abortSignal) => client.send(head, { abortSignal }), closed);
        return found.ContentLength;
      } catch (error) {
        if (status(error) === 404) return undefined;
        throw error;
      }
    });
  const same = (found: number | undefined) => {
    if (found !== size)
      throw new GroveIndexError("conflict", `The bucket holds another file under the name ${key}.`);
  };
  if (check) {
    const found = await there();
    if (found !== undefined) {
      same(found);
      return false;
    }
  }
  try {
    if (size <= PART) {
      await slot(() =>
        send(upload, 0, size, closed, (Body, abortSignal) =>
          client.send(
            new PutObjectCommand({ ...to, Body, ContentLength: size, IfNoneMatch: "*" }),
            { abortSignal },
          ),
        ),
      );
      return true;
    }
    const start = new CreateMultipartUploadCommand(to);
    const { UploadId } = await slot(() =>
      repeatable((abortSignal) => client.send(start, { abortSignal }), closed),
    );
    try {
      const Parts: { ETag?: string; PartNumber: number }[] = [];
      await each(
        Array(Math.ceil(size / PART)).keys(),
        async (i, stop) => {
          const end = Math.min(size, (i + 1) * PART);
          const part = { ...to, UploadId, PartNumber: i + 1, ContentLength: end - i * PART };
          const sent = await slot(() =>
            send(upload, i * PART, end, stop, (Body, abortSignal) =>
              client.send(new UploadPartCommand({ ...part, Body }), { abortSignal }),
            ),
          );
          Parts[i] = { ETag: sent.ETag, PartNumber: i + 1 };
          told?.();
        },
        closed,
      );
      const all = { ...to, UploadId, MultipartUpload: { Parts }, IfNoneMatch: "*" };
      await slot(() =>
        transfer(closed, (abortSignal) =>
          client.send(new CompleteMultipartUploadCommand(all), { abortSignal }),
        ),
      );
    } catch (error) {
      // An upload that is not completed keeps its parts in the bucket until it is ended.
      await client
        .send(new AbortMultipartUploadCommand({ ...to, UploadId }), {
          abortSignal: AbortSignal.timeout(closed?.aborted ? 1_000 : REQUEST_MS),
        })
        .catch(() => {});
      throw error;
    }
  } catch (error) {
    if (!refused(error)) throw error;
    same(await there());
    return false;
  }
  return true;
}

/**
 * Sends one swap of `current` until what happened is certain, and answers what `current` then
 * holds. A reply alone is trusted only when it is a success. After any other, `current` is read:
 * our record there means the swap landed; another record means it was refused; the record we meant
 * to replace proves nothing, because the swap can still land, so it is sent again. `doubt` is told
 * why, each time.
 */
export const swap = (bucket: Bucket, body: string, etag: string | undefined, o: Swapping = {}) =>
  swapRecord<Current>(bucket, CURRENT, body, etag, o);

interface Swapping {
  closed?: AbortSignal;
  doubt?: (error: unknown) => void;
}

/** The same for the record under another name. */
export async function swapRecord<T>(
  bucket: Bucket,
  key: string,
  body: string,
  etag: string | undefined,
  { closed, doubt }: Swapping = {},
): Promise<{ landed: boolean; now?: Tagged<T> }> {
  for (let pause = 100; ; pause = Math.min(pause * 2, RETRY_MAX_MS)) {
    let why: unknown;
    try {
      // Always one plain PUT: a multipart upload gets another kind of tag.
      const put = { ...bucket.target(key), Body: body, ContentType: "application/json" };
      const condition = etag ? { IfMatch: etag } : { IfNoneMatch: "*" };
      const sent = await bucket.client.send(new PutObjectCommand({ ...put, ...condition }), {
        abortSignal: AbortSignal.any([
          AbortSignal.timeout(REQUEST_MS),
          ...(closed ? [closed] : []),
        ]),
      });
      if (sent.ETag) return { landed: true, now: { record: JSON.parse(body), etag: sent.ETag } };
    } catch (error) {
      closed?.throwIfAborted();
      why = error;
    }
    const now = await readRecord<T>(bucket, key, closed);
    if (now && JSON.stringify(now.record) === body) return { landed: true, now };
    if (now?.etag !== etag) return { landed: false, now };
    doubt?.(why);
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
    repeatable((abortSignal) =>
      bucket.client.send(new PutObjectCommand({ ...bucket.target(key), Body, ...condition }), {
        abortSignal,
      }),
    );
  const accepted = async (condition: { IfMatch?: string; IfNoneMatch?: string }) => {
    try {
      await put("2", condition);
      return true;
    } catch (error) {
      if (refused(error)) return false;
      throw error;
    }
  };
  await put("1", { IfNoneMatch: "*" }).catch((error) => {
    // A create sent again after its answer was lost is refused: the name is this call's own.
    if (!refused(error)) throw error;
  });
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
async function namesOf(
  bucket: Bucket,
  { tables, ledger }: Current,
  slot: Slot,
  closed: AbortSignal,
) {
  /** The hash of each manifest. */
  const manifests = new Map<string, string>();
  const names = new Set([ledger.base]);
  for (let n = 1; n <= ledger.changes; n++) names.add(`${ledger.base}.${n}`);
  await each(
    Object.values(tables),
    async (key, stop) => {
      names.add(key);
      const bytes = await slot(() => get(bucket, key, stop));
      manifests.set(key, sha256(bytes));
      for (const { path } of filesOf(key, bytes)) names.add(path);
    },
    closed,
  );
  return { names, manifests };
}

/** The LanceDB name of a manifest that a record names. */
const manifestOf = (key: string) => key.slice(key.lastIndexOf("/") + 1, key.lastIndexOf("."));

/** The version of each table that a record names. */
export function versionsOf({ tables }: Current): Map<string, number> {
  return new Map(
    Object.entries(tables).map(([table, key]) => [table, Number(versionOf(manifestOf(key)))]),
  );
}

/**
 * Whether the bucket holds an index that LanceDB wrote there itself, as versions before this one
 * did: such an index has its own records and no `current`.
 */
export async function holdsOlderIndex(bucket: Bucket): Promise<boolean> {
  for await (const _ of listS3Objects(bucket, "_groveindex/")) return true;
  return false;
}

const noLinks = (cause: unknown) =>
  new GroveIndexError(
    "store_settings_invalid",
    "The index folder's file system makes no hard links, which publishing to a bucket needs.",
    { hint: "Keep the whole index folder on one file system that supports hard links.", cause },
  );

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

async function hashOf(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export interface BucketCopyOptions {
  /** The index folder. */
  dir: string;
  ledger: Ledger;
  /**
   * The bucket. Give the one client the program keeps for its whole life: its open connections
   * are used again, so a publish makes no new connection where one is free.
   */
  bucket: Bucket;
  /** The format number of the index. */
  format: number;
  /** The first pause before a failed publish or delete is tried again. */
  retryMs?: number;
  /** Told why, each time a publish or a delete failed and is tried again. */
  onFailure?: (error: unknown) => void;
  /**
   * Told when a try of a publish begins. What it answers is called once that is over, with the
   * seconds it took, its wait for another one's lock left out: none when it did not get that far.
   */
  onPublish?: () => (seconds?: number) => void;
  /** Told what each publish sent, once it has landed or was given up. */
  onPublished?: OnPublished;
  /** The restore that this folder publishes. */
  restored?: Restored;
  /** Set where a second server takes over by itself. */
  takeOver?: Writing;
  /** For tests: awaited by a publish once its ledger is cut, before it reads the tables. */
  afterCut?: () => Promise<void>;
}

/** What a file of the copy is, by its name there. */
function kindOf(key: string): CopiedKind {
  if (key.startsWith("ledger/")) return "ledger";
  if (key.startsWith("queue/")) return "queue";
  if (key.includes(".lance/_versions/")) return "manifest";
  return key.includes(".lance/_indices/") ? "index" : "data";
}

/** Which file the folder's ledger is. Another one in its place is another folder. */
const ledgerFile = (dir: string) => {
  const { dev, ino } = statSync(join(dir, "ledger.db"));
  return `${dev}:${ino}`;
};

/**
 * What this folder last landed: the record, every file it names, the queue files among them, and
 * the hash of each manifest.
 */
type Last = Applied & { names: Set<string>; queue: string[]; manifests: Map<string, string> };

/** The publishing side of a folder's copy: publish and tidy, one at a time across every program. */
export class BucketCopy {
  private last?: Last;
  private waiting?: PromiseWithResolvers<void>;
  /** Ends the pause between two tries. */
  private pause?: AbortController;
  private running = false;
  private sweeping = false;
  /** Resolved, and replaced, each time a round of deletes ends. */
  private swept = Promise.withResolvers<void>();
  /** Whether this program has tried to publish: before that, a killed one may have uploaded. */
  private tried = false;
  /** Files this program uploaded that no landed record names yet. */
  private readonly sent = new Set<string>();
  private replaced?: Replaced;
  /** When `current` was last known to change. */
  private changed = Number.NEGATIVE_INFINITY;
  /** When the last sign of life was due. */
  private looked = Number.NEGATIVE_INFINITY;
  /** Whether the try that runs has sent something that no later one sends again. */
  private moved = false;
  /** What the publish that runs has sent, in all of its tries. */
  private carried?: { began: number } & Pick<Published, "tries" | "files" | "bytes" | "largest">;
  private publishFailure?: unknown;
  private deleteFailure?: unknown;
  private readonly closed = new AbortController();
  private readonly uploads = slots(PARALLEL);
  private readonly deletes = slots(PARALLEL);

  private readonly options: BucketCopyOptions;
  /** The ledger file this program has open. */
  private readonly home: string;
  /** Parts that go to the bucket ahead of the job that names them, beside publishes. */
  readonly ahead: PartsAhead;

  private constructor(options: BucketCopyOptions) {
    this.options = options;
    this.home = ledgerFile(options.dir);
    const { dir, ledger, bucket } = options;
    this.ahead = new PartsAhead({
      dir,
      ledger,
      closed: this.closed.signal,
      create: async (upload, check) => {
        this.atHome();
        await create(bucket, upload, { slot: this.uploads, closed: this.closed.signal, check });
      },
    });
  }

  /**
   * Fails when the folder is not the one this program opened: it is gone, as when its disk is not
   * mounted, or another folder is in its place. Nothing of such a folder is published.
   */
  private atHome() {
    const { dir } = this.options;
    let found: string | undefined;
    try {
      found = ledgerFile(dir);
    } catch {}
    if (found !== this.home)
      throw new Error(
        found
          ? `The index folder ${dir} is not the one that was opened: its ledger is another file.`
          : `The index folder ${dir} is not there: it has no ledger.`,
      );
  }

  /**
   * Whether this folder writes the copy, from one read of `current`: it holds a mark of this
   * folder, or there is no copy yet and this folder never had one. False when another folder has
   * taken the copy over, when the copy is another index's, or when it is gone.
   */
  async writes(): Promise<boolean> {
    const held = await lock(this.options.dir, "publish", { signal: this.closed.signal });
    try {
      await this.load();
      return true;
    } catch (error) {
      if (!(error instanceof Replaced)) throw error;
      this.replaced = error;
      return false;
    } finally {
      held.release();
    }
  }

  /**
   * Checks that the bucket honours a write's condition and that the folder makes hard links, and
   * refuses either otherwise. Removes what a killed publish left in the folder.
   */
  static async open(options: BucketCopyOptions): Promise<BucketCopy> {
    await probe(options.bucket);
    // A program that is publishing right now has checked the folder, and clears it itself.
    const held = tryLock(options.dir, "publish");
    if (held)
      try {
        const staged = join(options.dir, STAGING);
        await rm(staged, { recursive: true, force: true });
        await mkdir(staged);
        writeFileSync(join(staged, "probe"), "");
        try {
          linkSync(join(staged, "probe"), join(staged, "probe.link"));
        } catch (error) {
          throw noLinks(error);
        }
        await rm(staged, { recursive: true });
      } finally {
        held.release();
      }
    return new BucketCopy(options);
  }

  /** The record this folder last landed, as far as this program knows it. */
  get record(): Current | undefined {
    return this.last?.record;
  }

  /** Why the last publish or delete failed, while it is being tried again. */
  get failure(): unknown {
    return this.publishFailure ?? this.deleteFailure;
  }

  /** Whether the listed files are being deleted here now, with no failure to try again. */
  get deleting(): boolean {
    return this.sweeping && this.deleteFailure === undefined;
  }

  /**
   * Stops trying, and ends the transfers that are running. A publish that has not landed fails.
   * Answers once no publish or delete holds a file of the folder.
   */
  async close(): Promise<void> {
    this.closed.abort(new GroveIndexError("unavailable", "The copy was closed."));
    await Promise.allSettled(this.work);
  }

  /** The publishes and deletes in progress, each of which holds a lock of the folder. */
  private readonly work = new Set<Promise<unknown>>();

  private during<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    const ended = () => this.work.delete(work);
    work.then(ended, ended);
    return work;
  }

  /**
   * Publishes everything committed before the call, and answers when the swap that holds it has
   * landed and is recorded in the ledger. Calls made together share one swap, and nothing is sent
   * when nothing is unpublished. A failure that can pass is tried again on a timer with growing
   * pauses, with no further call. Fails when the folder was replaced, or a table cannot be copied.
   *
   * The files the swap stopped naming are deleted after the answer, beside later publishes; see
   * `deleted`. The publish after `Ledger.erase` cuts a new base for the ledger, because a change
   * file can hold a removed id.
   */
  publish(): Promise<void> {
    this.waiting ??= Promise.withResolvers();
    const { promise } = this.waiting;
    // A new call tries now: the pause after a failure is for a publish nobody waits for.
    this.pause?.abort();
    if (!this.running) void this.during(this.run());
    return promise;
  }

  private async run() {
    this.running = true;
    const first = this.options.retryMs ?? RETRY_MS;
    for (let pause = first; this.waiting; ) {
      const callers = this.waiting;
      this.waiting = undefined;
      const over = this.options.onPublish?.();
      let took: number | undefined;
      try {
        this.closed.signal.throwIfAborted();
        // Before the lock's file and the uploads' folder: nothing is made where no disk is mounted.
        this.assertThere();
        // Its holder keeps the copy's sign of life. A wait for it is no failure, which would end that.
        const timeoutMs = Number.POSITIVE_INFINITY;
        const { signal } = this.closed;
        const held = await lock(this.options.dir, "publish", { signal, timeoutMs });
        const began = performance.now();
        this.carried ??= { began, tries: 0, files: 0, bytes: 0 };
        this.carried.tries++;
        try {
          while (await this.attempt());
        } finally {
          took = (performance.now() - began) / 1000;
          held.release();
        }
        this.publishFailure = undefined;
        this.tell();
        callers.resolve();
        pause = first;
        void this.during(this.sweep());
      } catch (error) {
        if (error instanceof Replaced) this.replaced = error;
        const passes =
          !(error instanceof GroveIndexError) ||
          ["unavailable", "store_locked"].includes(error.code);
        if (this.closed.signal.aborted || !passes) {
          this.tell(true);
          callers.reject(this.closed.signal.aborted ? this.closed.signal.reason : error);
          continue;
        }
        // The same callers wait for the next try, with any that came meanwhile.
        this.publishFailure = error;
        this.moved = false;
        this.options.onFailure?.(error);
        const later = this.waiting as PromiseWithResolvers<void> | undefined;
        later?.promise.then(callers.resolve, callers.reject);
        this.waiting = later ?? callers;
        this.pause = new AbortController();
        const signal = AbortSignal.any([this.closed.signal, this.pause.signal]);
        await sleep(pause, undefined, { signal }).catch(() => {});
        this.pause = undefined;
        pause = Math.min(pause * 2, RETRY_MAX_MS);
      } finally {
        // After the pause of one that failed: until its next try it is not over.
        over?.(took);
      }
    }
    this.running = false;
  }

  /** Tells what the publish that ran has sent. */
  private tell(failed = false) {
    if (!this.carried) return;
    const { began, ...sent } = this.carried;
    this.carried = undefined;
    const ms = performance.now() - began;
    this.options.onPublished?.({ ms, ...sent, ...(failed && { failed }) });
  }

  private count({ key, size: bytes }: Upload) {
    const { carried } = this;
    if (!carried) return;
    carried.files++;
    carried.bytes += bytes;
    if (bytes > (carried.largest?.bytes ?? -1)) carried.largest = { kind: kindOf(key), bytes };
  }

  /** The record this folder last landed, read again when another program of the folder swapped. */
  private async load(): Promise<Last | undefined> {
    const { ledger, bucket } = this.options;
    const marks = ledger.marks();
    if (this.last && this.last.record.mark === marks.landed) return this.last;
    // Another program of the folder landed a swap, and may have tidied since.
    this.last = undefined;
    this.sent.clear();
    const now = await readCurrent(bucket, this.closed.signal);
    if (!now) {
      if (marks.landed) throw new Replaced();
      return undefined;
    }
    // A swap that was being sent when the program was killed has landed.
    if (marks.sending && now.record.mark === marks.sending) this.landed(now.record);
    else if (marks.pulse && now.record.mark === marks.pulse) this.pulsed(marks.pulse);
    else if (now.record.mark !== marks.landed) throw new Replaced();
    known(now.record);
    if (takesOver(now.record) && !this.options.takeOver) throw otherSetting(true);
    const { names, manifests } = await namesOf(
      bucket,
      now.record,
      this.uploads,
      this.closed.signal,
    );
    const queue: string[] = JSON.parse(marks.queue ?? "[]");
    // While a swap is in doubt, the list can name queue files that never went up.
    if (!marks.sending) for (const file of queue) names.add(file);
    this.last = { ...now, names, queue, manifests };
    return this.last;
  }

  /**
   * Whether a table of the folder is not the one that was published, with later saves or without:
   * it lost the published version, or has another one of its number. LanceDB opens the version
   * before a lost one, and gives the lost one's number to the next save.
   */
  private async strayed(table: string, last: Last | undefined): Promise<boolean> {
    // A table made again after a reset can have a version of the old one's number: it is
    // another table, and never taken for the published one.
    const dropped: string[] = JSON.parse(this.options.ledger.marks().dropped ?? "[]");
    const published = dropped.includes(table) ? undefined : last?.record.tables[table];
    if (!last || !published) return false;
    const folder = join(this.options.dir, `${table}.lance`);
    const manifest = await newest(folder);
    if (!manifest) return false;
    if (versionOf(manifest) < versionOf(manifestOf(published))) return true;
    try {
      const bytes = await readFile(join(folder, "_versions", manifestOf(published)));
      return sha256(bytes) !== last.manifests.get(published);
    } catch (error) {
      // The upkeep deletes old versions.
      if (code(error) === "ENOENT") return false;
      throw error;
    }
  }

  /** Whether a table of the folder is not the one that the copy holds, or a later version of it. */
  strays(table: string): Promise<boolean> {
    return this.during(
      (async () => {
        const held = await lock(this.options.dir, "publish", { signal: this.closed.signal });
        let beating: ReturnType<BucketCopy["beating"]> | undefined;
        try {
          const last = await this.load();
          beating = this.beating();
          return await this.strayed(table, last);
        } finally {
          await beating?.stop();
          held.release();
        }
      })(),
    );
  }

  /**
   * Records a landed swap in one transaction: its mark, the changes it held, the queue files it
   * names, what it unnamed, and what it names again from the delete list.
   */
  private landed(
    record: Current,
    by: {
      queue?: string[];
      garbage?: string[];
      again?: string[];
      base?: string;
      dropped?: string[];
      erased?: number;
      forget?: string;
    } = {},
  ) {
    const { ledger } = this.options;
    ledger.write(() => {
      ledger.mark("landed", record.mark);
      ledger.mark("sending", undefined);
      if (by.queue) {
        ledger.mark("queue", JSON.stringify(by.queue));
        // A part sent ahead that the record names is kept as any other file from here on.
        ledger.dropAhead(by.queue);
      }
      // An erase since the base was cut keeps its request.
      if (by.base && ledger.marks().base === by.base) ledger.mark("base", undefined);
      if (by.forget && ledger.marks().forget === by.forget) ledger.mark("forget", undefined);
      if (by.dropped?.length) this.undropped(by.dropped);
      if (by.erased) ledger.dropErasing(by.erased);
      ledger.published(record.ledger.through ?? 0);
      ledger.deleted(by.again ?? []);
      ledger.toDelete(by.garbage ?? []);
    });
  }

  /** Records a landed pulse. What another swap in doubt has noted stays. */
  private pulsed(mark: string) {
    const { ledger } = this.options;
    ledger.write(() => {
      ledger.mark("landed", mark);
      ledger.mark("pulse", undefined);
    });
    this.changed = performance.now();
  }

  /**
   * Changes nothing in `current` but its mark, with the publish lock held and no other swap of this
   * folder on its way. The mark is in the ledger before it is sent, and is kept until it is known
   * what became of it, so a kill at any moment leaves a mark that this folder knows for its own.
   */
  private async beat(): Promise<void> {
    const { ledger, bucket } = this.options;
    const last = await this.load();
    if (!last) return;
    const mark = ledger.marks().pulse ?? randomUUID();
    ledger.mark("pulse", mark);
    const record = { ...last.record, mark };
    const { landed, now } = await swap(bucket, JSON.stringify(record), last.etag, {
      closed: this.closed.signal,
    });
    if (landed) {
      this.pulsed(mark);
      this.last = { ...last, record, etag: now!.etag };
      return;
    }
    // A swap that a killed program was sending can have landed: the next look finds it.
    this.last = undefined;
    if (!now || now.record.mark !== ledger.marks().sending) throw new Replaced();
  }

  /**
   * Keeps `current` changing beside work that holds the publish lock and can take long. Not after a
   * publish that failed until the next try has sent a file: a writer that cannot publish must not
   * look as if it could. `lost` ends when the folder was replaced meanwhile. `stop` answers once no
   * pulse is on its way.
   */
  private beating(): { lost: AbortSignal; stop(): Promise<void> } {
    const lost = new AbortController();
    if (!this.options.takeOver) return { lost: lost.signal, stop: async () => {} };
    const over = new AbortController();
    const signal = AbortSignal.any([over.signal, this.closed.signal]);
    const running = (async () => {
      while (!signal.aborted) {
        const able = !this.publishFailure || this.moved;
        const left = able ? this.changed + PULSE_MS - performance.now() : MOVED_MS;
        if (left > 0) await sleep(left, undefined, { signal }).catch(() => {});
        else
          await this.beat().catch(async (error) => {
            if (error instanceof Replaced) {
              this.replaced = error;
              lost.abort(error);
              over.abort();
            } else await sleep(RETRY_MS, undefined, { signal }).catch(() => {});
          });
      }
    })();
    return {
      lost: lost.signal,
      async stop() {
        over.abort();
        await running;
      },
    };
  }

  /** As `beating`, for a caller that holds the publish lock itself. */
  signs(): { lost: AbortSignal; stop(): Promise<void> } {
    return this.beating();
  }

  /**
   * The sign of life of a writer, for a timer: changes the mark of `current` when nothing has for
   * `PULSE_MS`. One that is not `able` to save, or whose publishes fail, sends none and only looks
   * whether it was replaced; a publish that waits to be tried again is tried now.
   */
  async pulse(able: () => Promise<boolean>): Promise<void> {
    if (this.replaced || (this.running && !this.publishFailure)) return;
    if (performance.now() - Math.max(this.changed, this.looked) < PULSE_MS) return;
    this.looked = performance.now();
    const { dir, ledger, bucket } = this.options;
    const can = !this.publishFailure && (await able().catch(() => false));
    const held = tryLock(dir, "publish");
    if (!held) return;
    try {
      this.atHome();
      if (can) return await this.beat();
      const now = await readCurrent(bucket, this.closed.signal);
      const { landed, sending, pulse } = ledger.marks();
      if (!now || ![landed, sending, pulse].includes(now.record.mark)) throw new Replaced();
    } catch (error) {
      if (error instanceof Replaced) this.replaced = error;
      throw error;
    } finally {
      held.release();
      this.pause?.abort();
    }
  }

  /** Takes these tables off the list of dropped ones: the copy no longer holds them as they were. */
  private undropped(names: string[]) {
    const { ledger } = this.options;
    ledger.write(() => {
      const left = (JSON.parse(ledger.marks().dropped ?? "[]") as string[]).filter(
        (name) => !names.includes(name),
      );
      ledger.mark("dropped", left.length ? JSON.stringify(left) : undefined);
    });
  }

  /**
   * One try. The files to send are hard links in a folder of the try's own, made as each is
   * chosen, so the folder's own work can delete any of them meanwhile and the upload still has its
   * bytes. Answers true when the try must be made again at once.
   */
  private async attempt(): Promise<boolean> {
    const { dir } = this.options;
    const id = randomUUID();
    const sweep = () => rm(join(dir, STAGING), { recursive: true, force: true });
    await sweep();
    await mkdir(join(dir, STAGING, id), { recursive: true });
    const held: { deletes?: Held; again: string[] } = { again: [] };
    try {
      return await this.send(id, held);
    } catch (error) {
      // The delete list has them, so after a failed try they may be deleted.
      for (const name of held.again) this.sent.delete(name);
      if (!(error instanceof Moved)) throw error;
      throw new Error(`The queue file ${error.message} that waiting work names is gone.`);
    } finally {
      held.deletes?.release();
      await sweep();
    }
  }

  /** A folder that is missing for a moment, as when its disk is not mounted, has no ledger file. */
  private assertThere(): void {
    const { dir } = this.options;
    if (!existsSync(join(dir, "ledger.db")))
      throw new Error(`The index folder ${dir} is not there: it has no ledger.`);
  }

  private async send(id: string, held: { deletes?: Held; again: string[] }): Promise<boolean> {
    const { ledger } = this.options;
    this.atHome();
    // On this program's first try, a killed program's try may have uploaded some of the files.
    const check = !this.tried && ledger.marks().sending !== undefined;
    this.tried = true;
    const last = await this.load();
    // A restore publishes once. After a lost reply, another swap would replace
    // the mark that the folder needs to recognise the restore on restart.
    if (this.options.restored && last?.record.mark === this.options.restored.id) return false;
    const beating = this.beating();
    try {
      return await this.sendWith(id, held, last, check, beating);
    } finally {
      await beating.stop();
    }
  }

  private async sendWith(
    id: string,
    held: { deletes?: Held; again: string[] },
    last: Last | undefined,
    check: boolean,
    beating: { lost: AbortSignal; stop(): Promise<void> },
  ): Promise<boolean> {
    const { dir, ledger, bucket, format } = this.options;
    const closed = AbortSignal.any([this.closed.signal, beating.lost]);
    const marks = ledger.marks();
    // A mark still being sent is kept, so that a swap sent before a kill is known if it lands.
    const mark = marks.sending ?? id;
    const names = new Set<string>();
    const uploads: Upload[] = [];
    const staged = join(dir, STAGING, id);
    /** Links a file of the folder for this try. */
    const stage = (name: string): Upload => {
      const from = join(staged, name);
      try {
        mkdirSync(dirname(from), { recursive: true });
        if (!existsSync(from)) linkSync(join(dir, name), from);
      } catch (error) {
        if (code(error) === "ENOENT") throw new Moved(name);
        throw ["EXDEV", "EPERM", "ENOTSUP", "EMLINK"].includes(String(code(error)))
          ? noLinks(error)
          : error;
      }
      return { key: name, size: statSync(from).size, from };
    };
    // A part sent ahead of its job is in the bucket already.
    const sentAhead = ledger.ahead();
    const queued = (files: string[]) => {
      for (const file of files)
        if (!last?.names.has(file) && !sentAhead.get(file)) uploads.push(stage(file));
    };

    // The ledger first, the tables after: a table may then be newer than the ledger, never older.
    // A queue file is deleted only after the transaction that stops naming it, so inside one
    // transaction every file the ledger names is there to link.
    const old = last?.record.ledger;
    // The last write of an erasure when the ledger of this publish is cut, or a moment before its
    // base is.
    let erased = 0;
    const beside = ledger.facts(BESIDE).join();
    const changes = ledger.write(() => {
      erased = ledger.lastErasing();
      const { bytes } = ledger.unpublished();
      if (
        old?.through === undefined ||
        ledger.marks().base ||
        old.layout !== LAYOUT ||
        (bytes > 0 && old.grown + bytes >= old.size)
      )
        return undefined;
      const files = ledger.files();
      queued(files);
      return { rows: ledger.outbox(), bytes, files };
    });
    let files: string[];
    let copy: Current["ledger"];
    let base: string | undefined;
    if (changes && old) {
      const { rows, bytes } = changes;
      files = changes.files;
      copy = { ...old, grown: old.grown + bytes, changes: old.changes + rows.length };
      copy.through = rows.at(-1)?.n ?? old.through;
      copy.chain = rows.reduce((chain, row) => chained(chain, row.changes), old.chain);
      for (const [i, row] of rows.entries())
        uploads.push({
          key: `${old.base}.${old.changes + i + 1}`,
          size: row.changes.length,
          from: row.changes,
        });
    } else {
      // The outbox fills from the first mark on, so the mark is set before the base is cut.
      if (!marks.sending) ledger.mark("sending", mark);
      const path = join(staged, "ledger.base");
      for (;;) {
        base = ledger.marks().base;
        await rm(path, { force: true });
        const through = ledger.base(path);
        const cut = new DatabaseSync(path, { readOnly: true });
        files = cut
          .prepare(WAITING_FILES)
          .all()
          .map(({ file }) => String(file));
        cut.close();
        try {
          ledger.write(() => queued(files));
        } catch (error) {
          // A queue file of the base is done and deleted since: cut again.
          if (error instanceof Moved) continue;
          throw error;
        }
        const { size } = await stat(path);
        const none = { grown: 0, changes: 0, chain: "" };
        const hash = await hashOf(path);
        copy = { base: `ledger/${id}.base`, size, hash, ...none, layout: LAYOUT, through };
        uploads.push({ key: copy.base, size, from: path });
        break;
      }
    }
    await this.options.afterCut?.();
    names.add(copy.base);
    for (let n = 1; n <= copy.changes; n++) names.add(`${copy.base}.${n}`);
    for (const file of files) names.add(file);

    // Read before the folder is: a table that a reset drops meanwhile fails this try.
    const dropped: string[] = JSON.parse(marks.dropped ?? "[]");
    const tables: Record<string, string> = {};
    const manifests = new Map<string, string>();
    let changed = false;
    for (const folder of (await readdir(dir)).filter((name) => name.endsWith(".lance")).sort()) {
      const table = folder.slice(0, -".lance".length);
      for (let missed: string | undefined; ; ) {
        const manifest = await newest(join(dir, folder));
        if (!manifest) break;
        if (await this.strayed(table, last))
          throw new GroveIndexError(
            "store_corrupt",
            `The table ${table} lost the version that its copy holds.`,
          );
        const published = dropped.includes(table) ? undefined : last?.record.tables[table];
        if (published?.startsWith(`${folder}/_versions/${manifest}.`)) {
          tables[table] = published;
          manifests.set(published, last!.manifests.get(published)!);
          for (const name of last!.names) if (name.startsWith(`${folder}/`)) names.add(name);
          break;
        }
        try {
          const content = await readFile(join(dir, folder, "_versions", manifest));
          const files = manifestFiles(content).files;
          const listed = files.map(({ path }) => `${folder}/${path}`);
          const fresh = listed.filter((name) => !last?.names.has(name)).map(stage);
          const sizes = new Map(files.map(({ path, size }) => [`${folder}/${path}`, size]));
          const cut = fresh.find(({ key, size }) => sizes.get(key) && sizes.get(key) !== size);
          if (cut)
            throw new GroveIndexError(
              "store_corrupt",
              `The table ${table} has a file that is not of its size: ${cut.key}.`,
            );
          tables[table] = `${folder}/_versions/${manifest}.${id}`;
          manifests.set(tables[table], sha256(content));
          for (const name of [...listed, tables[table]]) names.add(name);
          uploads.push(...fresh, { key: tables[table], size: content.length, from: content });
          changed = true;
          break;
        } catch (error) {
          // A file of this version is gone, so a newer version replaced it: choose again.
          if (!(error instanceof Moved) && code(error) !== "ENOENT") throw error;
          if (missed === manifest)
            throw new GroveIndexError(
              "store_corrupt",
              `The table ${table} lacks a file its newest version names.`,
              { cause: error },
            );
          missed = manifest;
        }
      }
    }
    // A removal is recorded before its rows go. One that was recorded since the ledger was cut
    // may be in the tables just read, so the record carries it.
    const erasures = ledger.erasuresSince(erased);
    if (!erasures || ledger.facts(BESIDE).join() !== beside) {
      // One went a step on meanwhile, or the tables of a change of embedders did. Nothing was sent yet: cut the ledger again.
      this.tried = !check;
      return true;
    }
    // A folder that is missing for a moment, as when its disk is not mounted, has no tables and
    // no ledger file.
    this.atHome();
    // A table that the copy holds and the folder lacks is never taken for dropped. Only a table
    // that a reset has named leaves the copy; for any other the publish fails and deletes nothing.
    const gone = Object.keys(last?.record.tables ?? {}).filter((table) => !tables[table]);
    const lost = gone.filter((table) => !dropped.includes(table));
    if (lost.length)
      throw new Error(`The index folder ${dir} lacks the table ${lost.join(", ")} of its copy.`);
    // An idle folder is silent.
    const on = last && takesOver(last.record);
    const settled =
      on === !!this.options.takeOver && last?.record.writer === this.options.takeOver?.url;
    if (settled && changes && !changes.rows.length && !changed && !gone.length && !marks.sending) {
      if (dropped.length) this.undropped(dropped);
      return false;
    }

    // No file is deleted from the copy before a landed record has stopped naming it, and a name
    // is not used twice, so deletes need no look at `current` and run beside publishes. The one
    // exception is a table set back to an older version, which names files again: such a publish
    // waits for the round of deletes that is running, holds the next one off until its swap is
    // recorded, and sends those files whether or not they were there.
    const again = ledger.deletes().filter((name) => names.has(name));
    if (again.length) {
      held.deletes = await lock(dir, "delete", { signal: closed });
      held.again = again;
      for (const name of again) this.sent.delete(name);
    }
    const queue = [
      ...new Set([...(JSON.parse(ledger.marks().queue ?? "[]") as string[]), ...files]),
    ];
    const index = marks.index ?? last?.record.index ?? randomUUID();
    ledger.write(() => {
      ledger.mark("index", index);
      ledger.mark("sending", mark);
      // Until the swap is recorded: every queue file the copy can hold.
      ledger.mark("queue", JSON.stringify(queue));
    });
    try {
      await each(
        uploads.filter(({ key }) => !this.sent.has(key)),
        async (upload, stop) => {
          // A file under this try's own name is sent again by the next one, however often that fails.
          const sent = () => {
            if (!upload.key.includes(id)) this.moved = true;
          };
          const o = { slot: this.uploads, closed: stop, check, sent };
          if (await create(bucket, upload, o)) this.count(upload);
          this.sent.add(upload.key);
          sent();
        },
        closed,
      );
    } catch (error) {
      // No swap of this try was sent, so nothing will name the files that carry its id.
      const own = uploads.map(({ key }) => key).filter((key) => key.includes(id));
      ledger.toDelete(own);
      for (const key of own) this.sent.delete(key);
      throw error;
    }
    // One swap at a time. A pulse that landed meanwhile changed the tag, and nothing else.
    await beating.stop();
    beating.lost.throwIfAborted();
    const from = this.last ?? last;
    // What a later release has written stays in the copy, and so does its number.
    const kept = Math.max(format, from?.record.format ?? format);
    const record = written(
      { ...from?.record, format: kept, mark, index, tables, ledger: copy },
      this.options.takeOver,
    );
    if (erasures.length) record.erasures = erasures;
    else delete record.erasures;
    if (this.options.restored) record.restored = this.options.restored;
    const { forget } = ledger.marks();
    if (forget && record.restored) record.restored = withoutIds(record.restored);
    this.atHome();
    const { landed, now } = await swap(bucket, JSON.stringify(record), from?.etag, {
      closed,
      doubt: (error) => {
        this.publishFailure = error;
        this.options.onFailure?.(error);
      },
    });
    if (!landed) {
      const { pulse } = ledger.marks();
      if (now && pulse && now.record.mark === pulse) {
        // The pulse whose reply was lost had landed.
        this.pulsed(pulse);
        this.last = undefined;
        return true;
      }
      if (!now || now.record.mark !== marks.sending) throw new Replaced();
      // The swap a killed program was sending landed after this one read `current`.
      this.landed(now.record);
      this.last = undefined;
      return true;
    }
    // Only now is the reply certain: what the old record named and the new one does not can
    // never be named again.
    const garbage = [...(last?.names ?? []), ...queue].filter((name) => !names.has(name));
    this.landed(record, { queue: files, garbage, again, base, dropped, erased, forget });
    this.last = { record, etag: now!.etag, names, queue: files, manifests };
    this.changed = performance.now();
    this.sent.clear();
    return false;
  }

  /**
   * Deletes the files listed for deletion, round after round until the list is empty, with growing
   * pauses after a failure. It runs beside publishes and never inside one.
   */
  private async sweep() {
    if (this.sweeping) return;
    this.sweeping = true;
    const { dir, ledger, bucket } = this.options;
    const signal = this.closed.signal;
    const first = this.options.retryMs ?? RETRY_MS;
    const turn = () => {
      this.swept.resolve();
      this.swept = Promise.withResolvers();
    };
    try {
      for (let pause = first; !signal.aborted && !this.replaced; turn()) {
        try {
          const held = await lock(dir, "delete", { signal, timeoutMs: Number.POSITIVE_INFINITY });
          try {
            const names = ledger.deletes();
            if (!names.length) {
              this.deleteFailure = undefined;
              return;
            }
            // Another server can have put a file back that is listed here, as a restore does.
            if (!(await this.stillWrites(signal))) {
              this.replaced = new Replaced();
              this.options.onFailure?.(this.replaced);
              return;
            }
            await each(
              names,
              (name) => this.deletes(() => dropS3Object(bucket, name, signal)),
              signal,
            );
            ledger.deleted(names);
          } finally {
            held.release();
          }
          this.deleteFailure = undefined;
          pause = first;
        } catch (error) {
          this.deleteFailure = error;
          if (!signal.aborted) this.options.onFailure?.(error);
          await sleep(pause, undefined, { signal }).catch(() => {});
          pause = Math.min(pause * 2, RETRY_MAX_MS);
        }
      }
    } finally {
      this.sweeping = false;
      turn();
    }
  }

  /** Whether `current` carries a mark of this folder. A publish beside this can change both. */
  private async stillWrites(signal: AbortSignal): Promise<boolean> {
    const { ledger, bucket } = this.options;
    const names = ["landed", "sending", "pulse"] as const;
    for (;;) {
      const before = ledger.marks();
      const now = await readCurrent(bucket, signal);
      const after = ledger.marks();
      // A pulse is noted before it is sent and until its fate is known, so its mark is here too.
      const own = [before, after].flatMap(({ landed, sending, pulse }) => [landed, sending, pulse]);
      // Before a first publish has landed there is no record.
      if (now ? own.includes(now.record.mark) : !own.some(Boolean)) return true;
      if (names.every((name) => before[name] === after[name])) return false;
    }
  }

  /**
   * Answers when every file that was listed for deletion at the call is deleted from the bucket:
   * after a publish has answered, that is every file it stopped naming. A failed delete is tried
   * again; `failure` says why meanwhile. Fails when the copy is closed or the folder was replaced.
   */
  async deleted(): Promise<void> {
    const { ledger } = this.options;
    const wanted = ledger.deletes();
    for (;;) {
      const left = new Set(ledger.deletes());
      if (!wanted.some((name) => left.has(name))) return;
      this.closed.signal.throwIfAborted();
      if (this.replaced) throw this.replaced;
      const round = this.swept.promise;
      void this.during(this.sweep());
      await round;
    }
  }

  /**
   * Whether the bucket holds every file that the copy's record names, each of its size, so that a
   * folder can be restored from it. Fails when another folder writes the copy now.
   */
  complete(): Promise<boolean> {
    return this.during(this.completeNow());
  }

  private async completeNow(): Promise<boolean> {
    const { dir, ledger, bucket } = this.options;
    const signal = this.closed.signal;
    // No swap comes between, and only files that `current` does not name are deleted meanwhile.
    const held = await lock(dir, "publish", { signal });
    let beating: ReturnType<BucketCopy["beating"]> | undefined;
    try {
      const now = await readCurrent(bucket, signal);
      const marks = ledger.marks();
      const own = [marks.landed, marks.sending, marks.pulse];
      if (!now || !own.includes(now.record.mark)) throw new Replaced();
      beating = this.beating();
      const { wanted } = await tablesOf(bucket, now.record, this.uploads, signal);
      const { base, size, changes } = now.record.ledger;
      wanted.set(base, size);
      for (let n = 1; n <= changes; n++) wanted.set(`${base}.${n}`, undefined);
      // While a swap is in doubt, the list can name queue files that never went up.
      if (!marks.sending)
        for (const file of JSON.parse(marks.queue ?? "[]") as string[]) wanted.set(file, undefined);
      const sizes = new Map<string, number>();
      for await (const { key, size } of listS3Objects(bucket, "", signal)) sizes.set(key, size);
      beating.lost.throwIfAborted();
      return [...wanted].every(
        ([name, size]) => sizes.has(name) && (size ?? sizes.get(name)) === sizes.get(name),
      );
    } catch (error) {
      if (error instanceof Gone) return false;
      throw error;
    } finally {
      await beating?.stop();
      held.release();
    }
  }

  /**
   * Deletes what nothing names: this folder's own garbage, the files a replaced server or a failed
   * publish left, and unfinished multipart uploads. The bucket is listed first and `current` read
   * after; only what was in the list is deleted, and only if `current` is this folder's last swap
   * with no swap in doubt. Otherwise nothing is deleted, and the answer is false. A young probe
   * stays: another server may be starting, and would take its loss for a bucket it cannot use.
   *
   * Publishes go on beside the listings and the deletes. They wait only while it is worked out what
   * to delete: a file or an upload that was listed and that neither `current` nor the ledger names
   * then is not on its way to be named, as whoever sends it holds that lock or has it in the ledger.
   */
  tidy(): Promise<boolean> {
    return this.during(this.tidyNow());
  }

  private async tidyNow(): Promise<boolean> {
    const { dir, ledger, bucket } = this.options;
    const signal = this.closed.signal;
    const listed: string[] = [];
    for await (const { key, at } of listS3Objects(bucket, "", signal))
      if (!key.startsWith("probe/") || at < Date.now() - PROBE_MS) listed.push(key);
    let uploads: S3Upload[] = [];
    for await (const upload of listS3Uploads(bucket, signal))
      if (OWN.test(upload.key)) uploads.push(upload);
    const held = await lock(dir, "publish", { signal });
    let beating = this.beating();
    try {
      if (!ledger.marks().landed || ledger.marks().sending) return false;
      // No pulse is on its way while the record is compared.
      await beating.stop();
      const marks = ledger.marks();
      const now = await readCurrent(bucket, signal);
      if (!now || now.record.mark !== marks.landed) return false;
      beating = this.beating();
      // With no swap in doubt, the ledger's list of the copy's queue files is exact.
      const queue: string[] = JSON.parse(marks.queue ?? "[]");
      const named = new Set([CURRENT, ...queue]);
      const { names } = await namesOf(bucket, now.record, this.uploads, signal);
      for (const name of names) named.add(name);
      for (const name of this.ahead.names()) named.add(name);
      // Uploads and tidy share the publish lock, so none that was listed is still running but that
      // of a part sent ahead, which is named. One that starts later has an id of its own.
      uploads = uploads.filter(({ key }) => !named.has(key));
      // Only what a copy writes is deleted: an object of any other name is somebody else's. The
      // list leaves out a part that is being sent ahead by now, and one that is sent later is
      // taken off it. No lock of the deletes is waited for here, as every publish would wait too.
      ledger.toDelete(listed.filter((key) => !named.has(key) && OWN.test(key)));
    } finally {
      await beating.stop();
      held.release();
    }
    await each(
      uploads,
      (upload) => this.deletes(() => dropS3Upload(bucket, upload, signal)),
      signal,
    );
    await this.deleted();
    return true;
  }
}

/** What a copy can need that this version knows of. */
const KNOWN = [TAKE_OVER];

/** Refuses a copy that needs what this version does not know of, such as another rule for who writes. */
function known({ needs = [] }: Current) {
  const unknown = needs.filter((name) => !KNOWN.includes(name));
  if (unknown.length)
    throw new GroveIndexError(
      "index_format_unsupported",
      `The copy in the bucket needs ${unknown.join(", ")}, which this version does not know.`,
      { hint: "Use the version of GroveIndex that the other servers of this index run." },
    );
}

/** What a server gets that was started without the setting its index has, or with one it lacks. */
export const otherSetting = (on: boolean) =>
  new GroveIndexError(
    "store_settings_invalid",
    `The servers of this index ${on ? "take" : "do not take"} over by themselves, and this one was started ${on ? "without" : "with"} --take-over.`,
    {
      hint: on
        ? "Start it with --take-over as well. To turn the setting off, stop every server and run `gidx adopt` with an empty folder."
        : "Start the server that writes the index with --take-over first: only that turns the setting on.",
    },
  );

const unreadFormat = (found: number, format: number) =>
  new GroveIndexError(
    "index_format_unsupported",
    `The copy in the bucket has format ${found}; this version reads format ${format}.`,
  );

/** The record of a copy this version can read. */
export function readable(now: Applied | undefined, format: number): Applied {
  if (!now)
    throw new GroveIndexError(
      "not_found",
      "The bucket holds no copy of an index: it has no `current`.",
    );
  if (!readsFormat(now.record.format, format)) throw unreadFormat(now.record.format, format);
  if (!LAYOUTS_READ.has(now.record.ledger.layout))
    throw new GroveIndexError(
      "index_format_unsupported",
      "The ledger in the bucket's copy has tables that this version does not read.",
      { hint: "Use the version of GroveIndex that wrote it." },
    );
  known(now.record);
  return now;
}

/** Notes that the tables of a folder are a copy's, before it gets the first or loses its ledger. */
export async function noteFollowing(dir: string): Promise<void> {
  await writeFile(join(dir, FOLLOWING), "", { flush: true });
  await syncFolders(dir, dir);
}

interface Restoring {
  format: number;
  mark?: string | (() => string);
  keep?: boolean;
  fresh?: boolean;
}

/**
 * Makes the folder `dir` what `current` names, whatever it held: downloads what is missing, puts
 * each manifest back under its LanceDB name, deletes table files that are not named, and builds the
 * ledger from its base and change files. With `keep`, table files that are not named stay, for the
 * searches of a follower that still read them, and the ledger lists them for the upkeep.
 * `ledger.db` is moved into place last: a folder without it is not complete, has the note
 * `FOLLOWING`, and is restored again. With `mark`, the folder becomes the writer whose swap carried that mark, and the restore fails when `current` no longer carries it. With `fresh`, no
 * file that is there is taken for whole: each is downloaded again. Answers the record it applied.
 *
 * The folder's ledger is replaced, so no program may have the folder open, this one included: the
 * restore holds it alone, and is refused with `store_locked` where one has.
 */
export async function restore(bucket: Bucket, dir: string, o: Restoring): Promise<Applied> {
  await mkdir(dir, { recursive: true });
  const held = await ownFolder(dir);
  try {
    return await restoreOwned(bucket, dir, o);
  } finally {
    held.release();
  }
}

/** The same for a folder that the caller holds alone. */
export async function restoreOwned(
  bucket: Bucket,
  dir: string,
  { format, mark, keep, fresh }: Restoring,
): Promise<Applied> {
  await rm(join(dir, STAGING), { recursive: true, force: true });
  for (let before: string | undefined; ; ) {
    // The folder's ledger is kept until the copy is known to be one this version can restore, and
    // every file of its tables to have a name that a copy gives.
    const now = readable(await readCurrent(bucket), format);
    // A mark that is a call is of a folder that sends pulses, which alone changes `current` now.
    if (typeof mark === "string" && now.record.mark !== mark) throw new Replaced();
    try {
      const tables = await tablesOf(bucket, now.record, slots(PARALLEL));
      await noteFollowing(dir);
      for (const suffix of ["", "-wal", "-shm"])
        await rm(join(dir, `ledger.db${suffix}`), { force: true });
      const own = typeof mark === "function" ? mark() : mark;
      await fill(bucket, dir, now.record, { mark: own, keep, fresh, tables });
      await rm(join(dir, FOLLOWING), { force: true });
      return now;
    } catch (error) {
      // A file is gone: the writer published again and tidied. Go on from the new record, keeping
      // the files that are still named. The same record again means the copy itself lacks a file.
      if (!(error instanceof Gone)) throw error;
      if (before === named(now.record))
        throw new GroveIndexError(
          "store_corrupt",
          `The copy in the bucket lacks ${error.message}.`,
        );
      before = named(now.record);
    }
  }
}

/** What a record names, whatever its mark: a pulse changes that alone. */
const named = ({ tables, ledger }: Current) => JSON.stringify([tables, ledger]);

/**
 * The files of the tables a record names, each with its size, and the manifests by their LanceDB
 * names.
 */
export async function tablesOf(bucket: Bucket, record: Current, slot: Slot, closed?: AbortSignal) {
  const wanted = new Map<string, number | undefined>();
  const manifests = new Map<string, Buffer>();
  await each(
    Object.values(record.tables),
    async (key, stop) => {
      const bytes = await slot(() => get(bucket, key, stop));
      for (const { path, size } of filesOf(key, bytes)) wanted.set(path, size);
      manifests.set(key.slice(0, key.lastIndexOf(".")), bytes);
    },
    closed,
  );
  return { wanted, manifests };
}

type Tables = Awaited<ReturnType<typeof tablesOf>>;

/** Downloads the wanted files the folder lacks, or all of them with `fresh`. */
async function fetched(
  bucket: Bucket,
  dir: string,
  { wanted }: Pick<Tables, "wanted">,
  slot: Slot,
  { closed, fresh }: { closed?: AbortSignal; fresh?: boolean } = {},
) {
  // A file that is there is whole, unless the folder was found damaged: a download is moved into
  // place only when it is complete.
  await each(
    wanted,
    async ([path, size], stop) => {
      const has = await stat(join(dir, path)).then(
        (found) => found.size,
        () => undefined,
      );
      if (fresh || has === undefined || (size !== undefined && has !== size))
        await slot(() => download(bucket, path, join(dir, path), { size, closed: stop }));
    },
    closed,
  );
}

/** Downloads the wanted files the folder lacks, then puts each manifest under its LanceDB name. */
async function place(
  bucket: Bucket,
  dir: string,
  tables: Tables,
  slot: Slot,
  closed?: AbortSignal,
) {
  await fetched(bucket, dir, tables, slot, { closed });
  const { manifests } = tables;
  for (const [path, bytes] of manifests) {
    const versions = dirname(join(dir, path));
    if (existsSync(versions)) {
      await writeFile(join(dir, `${path}.part`), bytes, { flush: true });
      await rename(join(dir, `${path}.part`), join(dir, path));
      continue;
    }
    // A new table's versions appear in one step with the first of them: to a search, rows beside
    // versions that are not there yet are a damaged table, and rows alone are no table.
    const made = `${versions}.new`;
    await rm(made, { recursive: true, force: true });
    await mkdir(made, { recursive: true });
    await writeFile(join(made, basename(path)), bytes, { flush: true });
    await rename(made, versions);
  }
}

/**
 * The table folders a record does not name, the files of the others that it does not name, and
 * the queue files its ledger does not name.
 */
export async function unnamed(
  dir: string,
  record: Pick<Current, "tables">,
  { wanted, manifests }: Tables,
) {
  const found = { folders: [] as string[], files: [] as string[] };
  for (const folder of (await readdir(dir)).filter((name) => name.endsWith(".lance"))) {
    if (!record.tables[folder.slice(0, -".lance".length)]) {
      found.folders.push(folder);
      continue;
    }
    for (const entry of await readdir(join(dir, folder), {
      recursive: true,
      withFileTypes: true,
    })) {
      const path = relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/");
      if (entry.isFile() && !wanted.has(path) && !manifests.has(path)) found.files.push(path);
    }
  }
  // No program has the folder open, so a queue file that the ledger does not name is nobody's:
  // one that was written again and not yet deleted, or one of a save the copy never had.
  for (const name of await readdir(join(dir, "queue")).catch(() => []))
    if (!wanted.has(`queue/${name}`)) found.files.push(`queue/${name}`);
  return found;
}

/** Deletes what `unnamed` found. */
async function dropUnnamed(dir: string, { folders, files }: Awaited<ReturnType<typeof unnamed>>) {
  for (const folder of folders) await rm(join(dir, folder), { recursive: true });
  for (const path of files) await rm(join(dir, path));
}

export async function fill(
  bucket: Bucket,
  dir: string,
  record: Current,
  {
    mark,
    keep,
    fresh,
    ...read
  }: { mark?: string; keep?: boolean; fresh?: boolean; tables?: Tables },
) {
  const slot = slots(PARALLEL);
  const tables = read.tables ?? (await tablesOf(bucket, record, slot));
  const part = join(dir, "ledger.db.part");
  // The tables are most of the copy, so their files come beside the ledger. No program sees them
  // before the manifests, which wait until the ledger is known to be whole.
  let queue: string[] = [];
  const works = [
    (closed: AbortSignal) => fetched(bucket, dir, tables, slot, { closed, fresh }),
    async (stop: AbortSignal) => {
      queue = await buildLedger(bucket, part, record, mark, slot, stop);
    },
  ];
  await each(works, (work, stop) => work(stop));
  const waiting = new Map(queue.map((file) => [file, undefined]));
  await fetched(bucket, dir, { wanted: waiting }, slot, { fresh });
  for (const file of queue) tables.wanted.set(file, undefined);

  await place(bucket, dir, tables, slot);
  const left = await unnamed(dir, record, tables);
  if (keep) await keepFor(dir, part, left);
  else await dropUnnamed(dir, left);
  await rename(part, join(dir, "ledger.db"));
}

/** Names the files that stay for searches in the ledger `part`, so that the upkeep deletes them later. */
export async function keepFor(
  dir: string,
  part: string,
  left: { folders: string[]; files: string[] },
) {
  const paths = [...left.files];
  for (const folder of left.folders)
    for (const entry of await readdir(join(dir, folder), { recursive: true, withFileTypes: true }))
      if (entry.isFile())
        paths.push(relative(dir, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
  const db = new DatabaseSync(part);
  try {
    db.exec(`CREATE TABLE kept(${LOCAL.kept})`);
    db.prepare("INSERT INTO kept SELECT value, ? FROM json_each(?)").run(
      Date.now(),
      JSON.stringify(paths),
    );
  } finally {
    db.close();
  }
}

/** Builds the ledger that a record names in the file `part`, and answers the queue files it names. */
export async function buildLedger(
  bucket: Bucket,
  part: string,
  record: Current,
  mark: string | undefined,
  slot: Slot,
  stop: AbortSignal,
): Promise<string[]> {
  const { base, size, hash, grown, changes, layout, chain } = record.ledger;
  const unfit = (why: string) =>
    new GroveIndexError("store_corrupt", `The ledger's copy in the bucket cannot be used: ${why}.`);
  await rm(part, { force: true });
  await rm(`${part}.part`, { force: true });
  await download(bucket, base, part, { size, closed: stop });
  const files: Buffer[] = [];
  const change = async (i: number, closed: AbortSignal) => {
    files[i] = await slot(() => get(bucket, `${base}.${i + 1}`, closed, grown));
  };
  await each(Array(changes).keys(), change, stop);
  if ((await hashOf(part)) !== hash) throw unfit("its base is not the one that was published");
  // Applying a change file answers true also when its table is missing, or the file before it
  // was left out. So the base's tables, and the number, order and bytes of the files, are checked.
  if (files.reduce(chained, "") !== chain)
    throw unfit("its change files are not the ones that were published, in their order");
  const db = new DatabaseSync(part);
  try {
    // As the ledger itself: a row that a change file deletes or changes leaves no bytes behind.
    db.exec("PRAGMA secure_delete = 1");
    const tables = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
    const held = Object.fromEntries(tables.map(({ name, sql }) => [name, sql]));
    const copied = Object.entries(LAYOUTS_READ.get(layout)!).map(([name, columns]) => [
      name,
      `CREATE TABLE ${name}(${columns})`,
    ]);
    if (JSON.stringify(Object.entries(held).sort()) !== JSON.stringify(copied.sort()))
      throw unfit("its base does not hold the tables it should");
    // Nothing else of this process runs meanwhile, and one commit for each file would take minutes.
    db.exec("BEGIN");
    for (const [i, file] of files.entries())
      if (!db.applyChangeset(file)) throw unfit(`change file ${i + 1} does not fit its base`);
    db.exec("COMMIT");
    // With the ledger, in one file: no kill leaves a folder that has the rows' files and not this.
    const erasure = db.prepare("INSERT OR REPLACE INTO erasures VALUES (?, ?)");
    for (const removal of record.erasures ?? []) erasure.run(removal.id, JSON.stringify(removal));
    const queue = db
      .prepare(WAITING_FILES)
      .all()
      .map(({ file }) => nameIn("queue", String(file)));
    if (mark) {
      db.exec(`CREATE TABLE marks(${LOCAL.marks})`);
      // The writer before kept its list of the copy's files to delete on its own disk. With
      // 'taken', the first publish of this folder deletes what the record does not name.
      db.prepare("INSERT INTO marks VALUES ('landed', ?1), ('taken', ?1), ('queue', ?2)").run(
        mark,
        JSON.stringify(queue),
      );
      if (record.index) db.prepare("INSERT INTO marks VALUES ('index', ?)").run(record.index);
    }
    return queue;
  } finally {
    db.close();
  }
}

/** What `follow` answers: the record it applied, and the table files and folders it does not name. */
export interface Followed extends Applied {
  /** Absent when only the mark changed, and with it no file. */
  unnamed?: string[];
  /** Whether a table was replaced by a new one of its name, or is gone: the writer's reset. */
  reset: boolean;
}

/**
 * Brings the tables of a follower's folder `dir` to what `current` names, and answers nothing when
 * that is still the record `from`. A follower only reads: its folder holds the tables and no
 * ledger, so a program can search it while this runs. Each manifest goes in under its LanceDB name
 * once its files are there, and a search then reads the new version.
 *
 * Without `from` the folder is made exactly what the record names, as at a start. With `from`,
 * files the record no longer names are left for the caller to delete once no search reads them.
 * A copy that was set back, by a reset or a table that is gone, cannot be followed in place: that
 * fails with `conflict`, and a new start of the follower restores it.
 */
export async function follow(
  bucket: Bucket,
  dir: string,
  { format, from, closed }: { format: number; from?: Applied; closed?: AbortSignal },
): Promise<Followed | undefined> {
  await mkdir(dir, { recursive: true });
  if (existsSync(join(dir, "ledger.db")))
    throw new GroveIndexError(
      "store_settings_invalid",
      `The folder ${dir} holds an index of its own, so it cannot follow a copy.`,
      { hint: "Give a follower an empty folder." },
    );
  const slot = slots(PARALLEL);
  for (let before: string | undefined; ; ) {
    const now = readable(await readCurrent(bucket, closed), format);
    if (now.etag === from?.etag) return undefined;
    if (from && isDeepStrictEqual(now.record.tables, from.record.tables))
      return { ...now, reset: false };
    try {
      const tables = await tablesOf(bucket, now.record, slot, closed);
      // A table that is gone, or shares no file with the one the folder holds, was dropped by the
      // writer's reset. A table written again in full looks the same, and is opened again too.
      // One of an earlier version was set back by a restore.
      const dropped: string[] = [];
      const [held, published] = [
        from ? versionsOf(from.record) : undefined,
        versionsOf(now.record),
      ];
      for (const [table, key] of Object.entries(from?.record.tables ?? {})) {
        const manifest = await readFile(join(dir, key.slice(0, key.lastIndexOf(".")))).catch(
          () => undefined,
        );
        const had = manifest
          ? manifestFiles(manifest).files.map(({ path }) => `${table}.lance/${path}`)
          : [];
        const back =
          published.get(table)! < held!.get(table)! ||
          now.record.restored?.id !== from!.record.restored?.id;
        if (!now.record.tables[table] || back || !had.some((path) => tables.wanted.has(path)))
          dropped.push(table);
      }
      if (!from) await noteFollowing(dir);
      await place(bucket, dir, tables, slot, closed);
      const { folders, files } = await unnamed(dir, now.record, tables);
      // The old table's versions go at once, or LanceDB would open the newest of them.
      for (const table of dropped) {
        const folder = `${table}.lance`;
        for (const path of files)
          if (path.startsWith(`${folder}/_versions/`)) await rm(join(dir, path));
      }
      // A table that is gone loses its versions in one step: from then on a search finds no
      // table. Its rows stay for the searches that are reading them, as unnamed files do.
      for (const folder of from ? folders : []) {
        const gone = join(dir, folder, "_versions.gone");
        await rm(gone, { recursive: true, force: true });
        await rename(join(dir, folder, "_versions"), gone).catch((error) => {
          if (code(error) !== "ENOENT") throw error;
        });
        await rm(gone, { recursive: true, force: true });
      }
      if (!from) await dropUnnamed(dir, { folders, files });
      return {
        ...now,
        unnamed: from ? [...folders, ...files] : [],
        reset: dropped.length > 0,
      };
    } catch (error) {
      // As in a restore: the writer published again and tidied.
      if (!(error instanceof Gone)) throw error;
      if (before === named(now.record))
        throw new GroveIndexError(
          "store_corrupt",
          `The copy in the bucket lacks ${error.message}.`,
        );
      before = named(now.record);
    }
  }
}

/**
 * The swap of a takeover: `from` with a new mark, and the setting of the server that takes it over.
 * Answers nothing when `current` was changed since `from` was read.
 */
export async function claim(
  bucket: Bucket,
  from: Applied,
  as?: Writing,
  mark: string = randomUUID(),
): Promise<Applied | undefined> {
  // The changes after the base came from another folder, so this one cuts its own base first.
  const { through: _, ...ledger } = from.record.ledger;
  const record = written({ ...from.record, mark, ledger }, as);
  const { landed, now } = await swap(bucket, JSON.stringify(record), from.etag);
  return landed ? now : undefined;
}

/**
 * Makes the folder `dir` the writer of the copy, after its writer was lost. The swap comes first and
 * changes nothing but the mark: it fences the writer before, whose swaps are refused from then on.
 * The folder is then restored from it. Answers nothing when another server's swap won.
 *
 * The folder is held alone from before the swap: one that is in use is refused with `store_locked`,
 * and nothing has changed. With `owned`, the caller holds it.
 */
export async function adopt(
  bucket: Bucket,
  dir: string,
  {
    format,
    fresh,
    owned,
    mark,
  }: { format: number; fresh?: boolean; owned?: boolean; mark?: string },
): Promise<Applied | undefined> {
  await mkdir(dir, { recursive: true });
  const held = owned ? undefined : await ownFolder(dir);
  try {
    const now = await claim(bucket, readable(await readCurrent(bucket), format), undefined, mark);
    return now && (await restoreOwned(bucket, dir, { format, mark: now.record.mark, fresh }));
  } finally {
    held?.release();
  }
}
