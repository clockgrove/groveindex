/**
 * Snapshots of an index: kept states of its copy, each with every file it names, in a place of
 * their own in a bucket. The server that writes the copy takes them, from the copy.
 *
 * The place holds one record, `backups`, that only a conditional write changes, and under each
 * snapshot's id the files that no snapshot before it had. A snapshot's manifest says for every
 * file which object holds it. An object is written once and under one name for good.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  type Bucket,
  buildLedger,
  checked,
  copyName,
  readable,
  create,
  type Current,
  download,
  each,
  get,
  Gone,
  probe,
  readCurrent,
  readRecord,
  STALL_MS,
  swapRecord,
  tablesOf,
  type Tagged,
} from "./bucket-copy.ts";
import type { BackupStatus, Snapshot, SnapshotRef, Snapshots } from "./contract/backup.ts";
import { GroveIndexError } from "./errors.ts";
import { FOLDER_FORMAT_VERSION } from "./index-format.ts";
import { lock } from "./ledger-lock.ts";
import { ERASED, type Ledger } from "./ledger.ts";
import type { RemovalStatus } from "./removal.ts";
import { dropS3Object, dropS3Upload, listS3Objects, listS3Uploads } from "./s3-request.ts";
import { slots } from "./several.ts";

const BACKUPS = "backups";
/** The id of a snapshot: when it was begun, and a few characters more. */
const ID = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-[0-9a-f]{6}$/;
const newId = () =>
  `${iso(Date.now()).slice(0, 19).replaceAll(":", "-")}-${randomBytes(3).toString("hex")}`;
/** The folder inside the index folder that a file lies in on its way from bucket to bucket. */
const PASSING = "backup";
/** Transfers at once: few, as a server answers searches beside them. */
const PARALLEL = 4;
/** How often a snapshot that could not hold the copy's deletes for long enough begins again. */
const ROUNDS = 5;
/** Deletes between two looks at the record. */
const BATCH = 100;
/** How long a snapshot that nobody finishes keeps others from being deleted. */
const ABANDONED_MS = 24 * 60 * 60_000;
export const KEEP_MS = 30 * 24 * 60 * 60_000;
/**
 * The most bytes of a snapshot's manifest, which is read into memory whole. It takes about 300 for
 * each file that it names: those of the tables, one for each commit since the ledger's base was cut,
 * and those of each job that waits. There is room for 800,000. The tables of 1,000,000 documents
 * have far fewer, and a new base is cut before the commits take more bytes than the last one.
 */
const MANIFEST_BYTES = 256 * 2 ** 20;
const [FIRST_RETRY_MS, LAST_RETRY_MS] = [60_000, 60 * 60_000];

/** What a snapshot's manifest holds: the kept `current`, and each file's object and size. */
export interface Manifest {
  record: Current;
  files: Record<string, [key: string, size: number]>;
}

const damaged = () =>
  new GroveIndexError("store_corrupt", "The manifest of a snapshot in the bucket is damaged.");

/** Reads a snapshot's manifest, and answers it once it names files as a copy does. */
async function readManifest(bucket: Bucket, key: string, closed?: AbortSignal): Promise<Manifest> {
  const bytes = await get(bucket, key, closed, MANIFEST_BYTES);
  let manifest: Partial<Manifest> | null;
  try {
    manifest = JSON.parse(bytes.toString());
  } catch {
    throw damaged();
  }
  const record = checked(manifest?.record, damaged);
  const files = manifest?.files ?? {};
  for (const [name, file] of Object.entries(files)) {
    copyName(name);
    if (typeof file?.[0] !== "string" || !Number.isSafeInteger(file[1])) throw damaged();
  }
  return { record, files };
}

interface Kept {
  id: string;
  /** When the state it holds was read. */
  at: number;
  until: number;
  bytes: number;
  manifest: string;
  /** The last erasure that was complete in the state it holds, as the ledger numbers them. */
  erased: number;
  scheduled?: true;
  /** Set until the objects are gone that were copied for it on the way and that it does not name. */
  spare?: true;
}

/** A snapshot whose objects go, but for those that a later one names. */
interface Expired {
  id: string;
  at: number;
  until: number;
  erased: number;
  /** Set once the others are gone. */
  gone?: true;
}

interface BackupRecord {
  format: 1;
  /** The id of the index that is backed up here. */
  index: string;
  /** The snapshot being taken. Only the server whose token this is can finish it. */
  making?: { id: string; token: string; at: number };
  snapshots: Kept[];
  expired: Expired[];
}

/** The folder whose copy is backed up. */
export interface Source {
  dir: string;
  ledger: Ledger;
  bucket: Bucket;
  /** Fails when another server has taken the copy over. */
  admit(): void;
  /** Whether the copy has everything that was committed before the call. */
  reach(): Promise<boolean>;
}

/** A place that holds snapshots, and a folder for what passes through on the way to another bucket. */
export interface Place {
  bucket: Bucket;
  passing: string;
}

/** A bucket in which the files of a snapshot have the names they had in the copy. */
export const viewOf = ({ client, target }: Bucket, { files }: Manifest): Bucket => ({
  client,
  target(name) {
    const file = files[name];
    if (!file) throw new Gone(name);
    return target(file[0]);
  },
});

const missing = (id: string) =>
  new GroveIndexError(
    "not_found",
    id === "latest" ? "There is no snapshot." : `There is no snapshot ${id}.`,
  );

/** The snapshot of this id, or the newest one for `latest`. */
const chosen = (record: BackupRecord | undefined, id: string): Kept => {
  const all = record?.snapshots ?? [];
  const found = id === "latest" ? newest(all) : all.find((kept) => kept.id === id);
  if (!found) throw missing(id);
  return found;
};

export interface Picked {
  kept: { id: string; at: number };
  manifest: Manifest;
}

/** A snapshot of a place that no server of its index has open. */
export async function readSnapshot({ bucket }: Place, id: string): Promise<Picked> {
  const kept = chosen((await readRecord<BackupRecord>(bucket, BACKUPS))?.record, id);
  return { kept, manifest: await readManifest(bucket, kept.manifest) };
}

export interface BackupOptions {
  source: Source;
  bucket: Bucket;
  /** How often a snapshot is taken by itself. Absent: only when asked. */
  everyMs?: number;
  keepMs?: number;
  /** For tests: how long the copy's deletes may be held. */
  holdMs?: number;
}

const iso = (at: number) => new Date(at).toISOString();
const newest = (all: Kept[]) =>
  all.reduce<Kept | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);
const shown = ({ id, at, until, bytes, scheduled }: Kept): Snapshot => ({
  id,
  at: iso(at),
  until: iso(until),
  bytes,
  scheduled: scheduled === true,
});

const conflict = (message: string, hint: string) =>
  new GroveIndexError("conflict", message, { hint });

export class Backups {
  private readonly o: BackupOptions;
  private readonly closed = new AbortController();
  /** The record as it was last read or written here. */
  private known?: BackupRecord;
  /** How many changes of the record this program has made. */
  private swaps = 0;
  /** Whether the last look at the place succeeded. */
  private isRead = false;
  private readonly manifests = new Map<string, Manifest>();
  /** The snapshot this program is taking. */
  private taking?: Promise<unknown>;
  private work: Promise<unknown> = Promise.resolve();
  private failure?: unknown;
  private timer?: NodeJS.Timeout;
  private retryMs = FIRST_RETRY_MS;

  constructor(o: BackupOptions) {
    this.o = o;
  }

  /** Begins the schedule, and reads what the place holds. */
  start() {
    if (this.timer || this.closed.signal.aborted) return;
    this.later(0);
  }

  async close(): Promise<void> {
    clearTimeout(this.timer);
    this.closed.abort(new GroveIndexError("unavailable", "The server is stopping."));
    await this.work.catch(() => {});
  }

  private later(ms: number) {
    clearTimeout(this.timer);
    if (this.closed.signal.aborted) return;
    // A timer holds at most 24 days, and another server can have changed the record.
    this.timer = setTimeout(() => void this.look(), Math.min(ms, LAST_RETRY_MS));
    this.timer.unref();
  }

  /** On the timer: takes a snapshot when one is due, and deletes what has had its time. */
  private async look() {
    try {
      this.o.source.admit();
      const { signal } = this.closed;
      await this.read(signal);
      if (!this.taking) {
        if (this.due() <= Date.now()) await (await this.take({ scheduled: true })).done;
        else if (this.known) await this.next(() => this.clean(signal));
      }
      this.failure = undefined;
      this.retryMs = FIRST_RETRY_MS;
      this.later(this.due() - Date.now());
    } catch (error) {
      if (this.closed.signal.aborted) return;
      this.failure = error;
      this.later(this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, LAST_RETRY_MS);
    }
  }

  private due(): number {
    const { everyMs } = this.o;
    if (everyMs === undefined) return Number.POSITIVE_INFINITY;
    const last = newest(this.known?.snapshots.filter(({ scheduled }) => scheduled) ?? []);
    return last ? last.at + everyMs : 0;
  }

  /** One after the other: what is taken and what is deleted. */
  private next<T>(work: () => Promise<T>): Promise<T> {
    const run = this.work.then(work, work);
    this.work = run.catch(() => {});
    return run;
  }

  private async read(signal?: AbortSignal): Promise<Tagged<BackupRecord> | undefined> {
    const { swaps } = this;
    try {
      const now = await readRecord<BackupRecord>(this.o.bucket, BACKUPS, signal);
      if (now && now.record.format !== 1)
        throw new GroveIndexError(
          "index_format_unsupported",
          "The backup place was written by another version of GroveIndex.",
          { hint: "Give --backup another prefix, or use the version that wrote it." },
        );
      // A read beside a swap of this program may answer what was before it.
      if (swaps === this.swaps) this.known = now?.record;
      this.isRead = true;
      return now;
    } catch (error) {
      this.isRead = false;
      throw error;
    }
  }

  /** Changes the record under the tag it was read, again when another server came first. */
  private async change(
    to: (now: BackupRecord) => BackupRecord | undefined,
    signal: AbortSignal,
  ): Promise<Tagged<BackupRecord> | undefined> {
    const { index } = this.o.source.ledger.marks();
    if (!index) throw new GroveIndexError("unavailable", "The index has no copy to back up yet.");
    for (;;) {
      const now = await this.read(signal);
      if (!now) await this.empty(signal);
      const before: BackupRecord = now?.record ?? { format: 1, index, snapshots: [], expired: [] };
      if (before.index !== index)
        throw new GroveIndexError(
          "store_settings_invalid",
          "The backup place holds the snapshots of another index. Nothing was changed.",
          { hint: "Give --backup a prefix of this index's own." },
        );
      const after = to(before);
      if (!after || after === before) return now;
      const body = JSON.stringify(after);
      const { landed, now: held } = await swapRecord<BackupRecord>(
        this.o.bucket,
        BACKUPS,
        body,
        now?.etag,
        { closed: signal },
      );
      if (!landed) continue;
      this.swaps++;
      this.known = held!.record;
      return held;
    }
  }

  /** Refuses a place that holds what is not a snapshot's: what no snapshot names is deleted there. */
  private async empty(signal: AbortSignal) {
    for await (const { key } of listS3Objects(this.o.bucket, "", signal)) {
      if (key.startsWith("probe/") || ID.test(key.slice(0, key.indexOf("/")))) continue;
      throw new GroveIndexError(
        "store_settings_invalid",
        `The place for snapshots holds objects that are not snapshots, such as ${key}.`,
        { hint: "Give --backup a prefix that holds nothing." },
      );
    }
    await probe(this.o.bucket);
  }

  private async manifest({ manifest }: Pick<Kept, "manifest">, signal: AbortSignal) {
    let held = this.manifests.get(manifest);
    if (!held) {
      held = await readManifest(this.o.bucket, manifest, signal);
      this.manifests.set(manifest, held);
    }
    return held;
  }

  /** The snapshots, the newest first. */
  async list(): Promise<Snapshots> {
    const now = await this.read(this.closed.signal);
    const all = [...(now?.record.snapshots ?? [])].sort((a, b) => b.at - a.at).map(shown);
    return { snapshots: all, ...this.state() };
  }

  /**
   * Begins a snapshot of what is saved now, and answers its id once the place has it noted. `done`
   * answers when it is whole. One that was begun and not finished goes on, with what it has.
   */
  async take({
    keepMs = this.o.keepMs ?? KEEP_MS,
    scheduled,
  }: {
    keepMs?: number;
    scheduled?: boolean;
  } = {}): Promise<{ id: string; done: Promise<Snapshot> }> {
    if (this.taking)
      throw conflict("A snapshot is being taken.", "Ask for another one when it is done.");
    const begun = Promise.withResolvers<string>();
    const done = this.next(async () => {
      const { signal } = this.closed;
      this.o.source.admit();
      const token = randomUUID();
      await this.reach();
      const held = await this.change(
        (now) => ({
          ...now,
          making: {
            id: now.making?.id ?? newId(),
            at: now.making?.at ?? Date.now(),
            token,
          },
        }),
        signal,
      );
      const { record } = held!;
      const { id } = record.making!;
      begun.resolve(id);
      const kept = await this.make(id, token, record.snapshots, { keepMs, scheduled }, signal);
      this.failure = undefined;
      // The next one can be asked for: it waits for what follows here.
      this.taking = undefined;
      // The snapshot is whole, whatever becomes of the older ones: the timer looks again.
      await this.clean(signal).catch(() => {});
      return shown(kept);
    });
    this.taking = done;
    const over = () => {
      if (this.taking === done) this.taking = undefined;
    };
    done.then(over, (error) => {
      over();
      this.failure = error;
      begun.reject(error);
    });
    return { id: await begun.promise, done };
  }

  /** What was answered before a snapshot began is in it. */
  private async reach() {
    if (!(await this.o.source.reach()))
      throw new GroveIndexError("unavailable", "The index's copy lacks the last saves.", {
        hint: "`copy.error` in the status says why.",
      });
  }

  private async make(
    id: string,
    token: string,
    others: Kept[],
    { keepMs, scheduled }: { keepMs: number; scheduled?: boolean },
    signal: AbortSignal,
  ): Promise<Kept> {
    const { source, bucket, holdMs = STALL_MS } = this.o;
    const held = new Map<string, [key: string, size: number]>();
    for (const kept of others)
      for (const [name, file] of Object.entries((await this.manifest(kept, signal)).files))
        held.set(name, file);
    // What an earlier try has copied is there already.
    const own = `${id}/`;
    for await (const { key, size } of listS3Objects(bucket, own, signal))
      held.set(key.slice(own.length), [key, size]);
    for (let round = 1; ; round++) {
      let late = false;
      try {
        // Most of it beside the copy's deletes, so that a removal does not wait for it.
        await this.copyAll(id, held, false, signal);
        const deleting = await lock(source.dir, "delete", {
          signal,
          timeoutMs: Number.POSITIVE_INFINITY,
        });
        let at: number;
        let record: Current;
        let erased: number;
        let names: Map<string, number | undefined>;
        // A bucket that hangs must not hold the copy's deletes up for longer than one transfer may.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(holdMs)]);
        try {
          at = Date.now();
          ({ record, names, erased } = await this.copyAll(id, held, true, limit));
        } catch (error) {
          late = limit.aborted;
          throw error;
        } finally {
          deleting.release();
        }
        const files: Manifest["files"] = Object.fromEntries(
          [...names.keys()].map((name) => [name, held.get(name)!]),
        );
        await this.check(files, held, signal);
        const manifest = `${id}/manifest-${token}`;
        const body = Buffer.from(JSON.stringify({ record, files } satisfies Manifest));
        await create(
          bucket,
          { key: manifest, size: body.length, from: body },
          { slot: slots(1), closed: signal, check: true },
        );
        const kept: Kept = {
          id,
          at,
          until: at + keepMs,
          bytes: Object.values(files).reduce((sum, [, size]) => sum + size, 0),
          manifest,
          erased,
          ...(scheduled && { scheduled }),
          spare: true,
        };
        await this.change((now) => {
          if (now.making?.token !== token)
            throw conflict(
              "Another server took over the snapshots of this index.",
              "Ask the server that writes the index now.",
            );
          const { making: _, ...rest } = now;
          return { ...rest, snapshots: [...now.snapshots, kept] };
        }, signal);
        return kept;
      } catch (error) {
        const passes = error instanceof Again || late;
        if (signal.aborted || !passes || round === ROUNDS)
          throw error instanceof Again || !passes || signal.aborted
            ? error
            : new GroveIndexError("unavailable", "The backup bucket is too slow.", {
                cause: error,
              });
      } finally {
        await rm(join(source.dir, PASSING), { recursive: true, force: true });
      }
    }
  }

  /**
   * Copies every file that `current` names and no snapshot has, and answers the names. With `all`,
   * while no file of the copy is deleted, also the queue files, which only the ledger names. That
   * rebuilds the ledger, so one that cannot be restored is found now.
   */
  private async copyAll(
    id: string,
    held: Map<string, [key: string, size: number]>,
    all: boolean,
    signal: AbortSignal,
  ): Promise<{ record: Current; names: Map<string, number | undefined>; erased: number }> {
    const { source, bucket } = this.o;
    const slot = slots(PARALLEL);
    const passing = join(source.dir, PASSING);
    for (let before: string | undefined; ; ) {
      const now = await readCurrent(source.bucket, signal);
      if (!now) throw new GroveIndexError("unavailable", "The index has no copy to back up yet.");
      // A later release can have taken the index over meanwhile.
      const { record } = readable(now, FOLDER_FORMAT_VERSION);
      let erased = 0;
      try {
        const { wanted, manifests } = await tablesOf(source.bucket, record, slot, signal);
        const names = new Map(wanted);
        for (const key of Object.values(record.tables))
          names.set(key, manifests.get(key.slice(0, key.lastIndexOf(".")))!.length);
        const { base, size, changes } = record.ledger;
        names.set(base, size);
        for (let n = 1; n <= changes; n++) names.set(`${base}.${n}`, undefined);
        if (all) {
          const ledger = join(passing, "ledger");
          const queue = await buildLedger(source.bucket, ledger, record, undefined, slot, signal);
          for (const file of queue) names.set(file, undefined);
          erased = lastErased(ledger);
        }
        const lacking = [...names].filter(([name, size]) => {
          const file = held.get(name);
          return !file || (size !== undefined && file[1] !== size);
        });
        await each(
          lacking.map(([name, size], n) => ({ name, size, path: join(passing, `${n}`) })),
          (file, stop) =>
            slot(async () => {
              await download(source.bucket, file.name, file.path, {
                size: file.size,
                closed: stop,
              });
              const { size } = await stat(file.path);
              const key = `${id}/${file.name}`;
              // The transfers of a large file's parts take turns of their own.
              const sent = { slot: slots(PARALLEL), closed: stop, check: true };
              await create(bucket, { key, size, from: file.path }, sent);
              await rm(file.path);
              held.set(file.name, [key, size]);
            }),
          signal,
        );
        return { record, names, erased };
      } catch (error) {
        // The copy has moved on: go on from the new record, with what is copied.
        if (!(error instanceof Gone)) throw error;
        const named = JSON.stringify([record.tables, record.ledger]);
        if (before === named)
          throw new GroveIndexError("store_corrupt", `The copy lacks ${error.message}.`);
        before = named;
      }
    }
  }

  /** Looks for every file a snapshot is to name, as another server can have deleted since. */
  private async check(
    files: Manifest["files"],
    held: Map<string, [key: string, size: number]>,
    signal: AbortSignal,
  ) {
    const there = new Map<string, number>();
    for await (const { key, size } of listS3Objects(this.o.bucket, "", signal))
      there.set(key, size);
    const lost = Object.entries(files).filter(([, [key, size]]) => there.get(key) !== size);
    for (const [name] of lost) held.delete(name);
    if (lost.length) throw new Again("unavailable", "The backup bucket lost files of a snapshot.");
  }

  /** A snapshot to restore, by its id or `latest`. */
  async pick(id: string, signal: AbortSignal): Promise<Picked> {
    const kept = chosen((await this.read(signal))?.record, id);
    return { kept, manifest: await this.manifest(kept, signal) };
  }

  view(manifest: Manifest): Bucket {
    return viewOf(this.o.bucket, manifest);
  }

  /** Keeps the present state, after any snapshot that is being taken, and answers its manifest. */
  async keepNow(signal: AbortSignal): Promise<Manifest> {
    while (this.taking) await this.taking.catch(() => {});
    const { id } = await (await this.take()).done;
    return (await this.pick(id, signal)).manifest;
  }

  /** The restore that is being made. No snapshot is deleted meanwhile. */
  private restoring?: string;

  /** Runs a restore, one at a time. Its failure is told as that of a snapshot is. */
  async during<T>(restore: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.restoring) throw conflict("A snapshot is being restored.", "Wait until that is done.");
    this.restoring = restore;
    try {
      this.o.source.admit();
      this.failure = undefined;
      return await work(this.closed.signal);
    } catch (error) {
      this.failure = error;
      throw error;
    } finally {
      this.restoring = undefined;
    }
  }

  /** Deletes a snapshot before its time. */
  async drop(id: string): Promise<void> {
    if (this.taking) throw conflict("A snapshot is being taken.", "Delete one when it is done.");
    if (this.restoring)
      throw conflict("A snapshot is being restored.", "Delete one when it is done.");
    const { signal } = this.closed;
    await this.next(async () => {
      this.o.source.admit();
      await this.change((now) => {
        const found = now.snapshots.filter((kept) => kept.id === id);
        if (!found.length && now.making?.id !== id) throw missing(id);
        return expire(now, found);
      }, signal);
    });
    void this.next(() => this.clean(signal)).catch((error) => {
      this.failure = error;
    });
  }

  /**
   * Deletes the snapshots that have had their time, but for the newest whole one, and the objects
   * that no snapshot names. Only under ids that the record gives up, and only while it has not
   * changed since and no snapshot is being taken: one that is may name any file of the others.
   */
  private async clean(signal: AbortSignal): Promise<void> {
    if (this.restoring) return;
    const { bucket } = this.o;
    const now = Date.now();
    let held = await this.change((record) => {
      if (record.making && now - record.making.at < ABANDONED_MS) return undefined;
      const last = newest(record.snapshots);
      const due = record.snapshots.filter((kept) => kept !== last && kept.until <= now);
      return due.length || record.making ? expire(record, due) : record;
    }, signal);
    if (!held || held.record.making) return;
    const objects = new Map<string, { key: string; at: number }[]>();
    for await (const { key, at } of listS3Objects(bucket, "", signal)) {
      const id = key.slice(0, key.indexOf("/"));
      if (!ID.test(id)) continue;
      if (!objects.has(id)) objects.set(id, []);
      objects.get(id)!.push({ key, at });
    }
    // A replaced server can have uploaded after its snapshot was given up.
    held = await this.change((record) => {
      if (record.making) return undefined;
      const ids = new Set([...record.snapshots, ...record.expired].map(({ id }) => id));
      const strays = [...objects].filter(([id]) => !ids.has(id));
      if (!strays.length) return record;
      const given = strays.map(([id, found]) => ({
        id,
        at: Math.min(...found.map(({ at }) => at)),
        until: now,
        erased: 0,
      }));
      return { ...record, expired: [...record.expired, ...given] };
    }, signal);
    if (!held || held.record.making) return;
    const { record, etag } = held;
    const named = new Set<string>();
    for (const kept of record.snapshots) {
      named.add(kept.manifest);
      for (const [key] of Object.values((await this.manifest(kept, signal)).files)) named.add(key);
    }
    const given = [
      ...record.expired.filter(({ gone }) => !gone),
      ...record.snapshots.filter(({ spare }) => spare !== undefined),
    ];
    if (!given.length) return;
    const garbage = given
      .flatMap(({ id }) => objects.get(id) ?? [])
      .map(({ key }) => key)
      .filter((key) => !named.has(key));
    for (let i = 0; i < garbage.length; i += BATCH) {
      if ((await this.read(signal))?.etag !== etag) return;
      const slot = slots(PARALLEL);
      await each(
        garbage.slice(i, i + BATCH),
        (key, stop) => slot(() => dropS3Object(bucket, key, stop)),
        signal,
      );
    }
    await this.endUploads(new Set(given.map(({ id }) => id)), signal);
    const left = new Set([...named].map((key) => key.slice(0, key.indexOf("/"))));
    await this.change((after) => {
      if (JSON.stringify(after) !== JSON.stringify(record)) return undefined;
      return {
        ...record,
        snapshots: record.snapshots.map(({ spare: _, ...kept }) => kept),
        expired: record.expired
          .filter(({ id }) => left.has(id))
          .map((kept) => ({ ...kept, gone: true })),
      };
    }, signal);
    const manifests = new Set(record.snapshots.map(({ manifest }) => manifest));
    for (const key of this.manifests.keys()) if (!manifests.has(key)) this.manifests.delete(key);
  }

  /** Ends the uploads that a killed server left under these ids. */
  private async endUploads(ids: Set<string>, signal: AbortSignal) {
    const { bucket } = this.o;
    for await (const upload of listS3Uploads(bucket, signal))
      if (ids.has(upload.key.split("/")[0]!)) await dropS3Upload(bucket, upload, signal);
  }

  /**
   * The snapshots that can still hold what was removed: those of a state in which `erased`, the
   * last erasure that is complete in the index, was not. Without it, as while one is open, all.
   */
  holding(erased = Number.POSITIVE_INFINITY): Pick<RemovalStatus, "backups" | "backupsUnread"> {
    if (!erased) return {};
    if (!this.isRead) return { backupsUnread: true };
    if (!this.known) return {};
    const { snapshots, expired, making } = this.known;
    const all: SnapshotRef[] = [
      ...snapshots
        .filter((kept) => kept.spare || kept.erased < erased)
        .map(({ id, at, until }) => ({ id, at: iso(at), until: iso(until) })),
      ...expired
        .filter((kept) => !kept.gone && kept.erased < erased)
        .map(({ id, at, until }) => ({ id, at: iso(at), until: iso(until) })),
      ...(making ? [{ id: making.id, at: iso(making.at) }] : []),
    ];
    return all.length ? { backups: all } : {};
  }

  status(): BackupStatus {
    const last = newest(this.known?.snapshots ?? []);
    const due = this.due();
    return {
      ...(last && { last: shown(last) }),
      ...(Number.isFinite(due) && due > 0 && { next: iso(due) }),
      ...this.state(),
    };
  }

  private state(): Pick<BackupStatus, "making" | "restoring" | "error"> {
    const { failure } = this;
    return {
      ...(this.taking && this.known?.making && { making: this.known.making.id }),
      ...(this.restoring && { restoring: this.restoring }),
      ...(failure !== undefined && {
        error:
          failure instanceof GroveIndexError
            ? { code: failure.code, message: failure.message }
            : { code: "unavailable", message: (failure as Error).message ?? String(failure) },
      }),
    };
  }
}

/** A snapshot that begins again with what it has. */
class Again extends GroveIndexError {}

/** The last complete erasure that a restored ledger has noted. */
function lastErased(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare(ERASED).get()?.value ?? 0);
  } finally {
    db.close();
  }
}

/** The record without these snapshots and without one that was begun: their objects are to go. */
function expire({ making, ...now }: BackupRecord, given: Kept[]): BackupRecord {
  return {
    ...now,
    snapshots: now.snapshots.filter((kept) => !given.includes(kept)),
    expired: [
      // What a snapshot kept of an older one can go with it.
      ...now.expired.map(({ gone: _, ...kept }) => kept),
      ...given.map(({ id, at, until, erased, spare }) => ({
        id,
        at,
        until,
        erased: spare ? 0 : erased,
      })),
      ...(making ? [{ id: making.id, at: making.at, until: Date.now(), erased: 0 }] : []),
    ],
  };
}
