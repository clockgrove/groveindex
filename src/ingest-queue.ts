import { randomUUID } from "node:crypto";
import { sortedJson } from "./conversion.ts";
import { sha256Hex, type UnreadDocument } from "./source.ts";
import type { IngestJobStatus, Price } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import {
  ACTIVE,
  heldBack,
  INGEST_BATCH_SIZE,
  type IngestInput,
  type Exclusive,
  type IngestItem,
  type IngestState,
  IngestLedger,
} from "./ingest-ledger.ts";
import { CheckpointTooLarge } from "./commit-intent.ts";
import { publishCheckpoint } from "./indexer.ts";
import { type IngestResults, localResults } from "./ingest-files.ts";
import type { IngestClaim, IngestObjects } from "./ingest-objects.ts";
import type { LanceStore } from "./lance-store.ts";
<<<<<<< HEAD
import { AT_ONCE, several } from "./several.ts";
=======
import { several } from "./several.ts";
>>>>>>> origin/main
import { operation } from "./telemetry.ts";

type Input = Omit<IngestInput, "job">;
type Header = {
  total: number;
  control?: "paused" | "cancelled";
  price?: Price;
  /** What the job still does once every item has settled. */
  finish?: unknown;
};
type Details = {
  input?: unknown;
  header?: Header;
  shard?: string;
  token?: string;
  counts?: Counts;
  unread?: UnreadDocument[];
  /** When its result was ready for the writer. */
  stagedAt?: number;
};
/** What processing a document used, summed over a job by `status`. */
export type Counts = Record<string, number>;

export type IngestFailures = Map<number, NonNullable<IngestItem["error"]>>;

export interface IngestProcessor {
  /** The versions this processor makes. Output staged under any other is made again. */
  versions?: Pick<IngestItem, "format" | "embedder">;
  /** Throws while no item can be processed at all, which charges none of them. */
  check?(): Promise<void>;
  /** Price unreadable items as unknown and raise their typed errors in process.
   * A job-wide preflight failure aborts this step before any spend. */
  price(items: IngestItem[]): Promise<Price>;
  process(
    item: IngestItem,
    renew: () => Promise<void>,
  ): Promise<Uint8Array | { bytes: Uint8Array; counts: Counts; unread?: UnreadDocument[] }>;
  /** Called inside the ledger batch. Only stage replay-safe store mutations here.
   * Returns the items that can no longer be published, by sequence. */
  publish(results: { item: IngestItem; bytes: Uint8Array }[]): Promise<IngestFailures | void>;
  /** Whether these items, which nobody has tried, may be processed some at a time. */
  together?(items: IngestItem[]): boolean;
  /** Called once inside the ledger batch after every item has settled, with the same rules. */
  finish?(finish: unknown, items: IngestItem[]): Promise<void>;
}

const attempts = 3;
const details = (item: IngestItem) => item.details as Details;
const original = (item: IngestItem): IngestItem => ({ ...item, details: details(item).input });
const pending = ({ state }: Pick<IngestItem, "state">) => ACTIVE.some((name) => name === state);

function release(row: IngestItem) {
  row.state = "queued";
  row.retryAt = 0;
}

function stage(row: IngestItem, size: number, now: number) {
  row.state = "embedded";
  row.retryAt = 0;
  row.stagedBytes = size;
  details(row).stagedAt = now;
}

function header(items: IngestItem[]) {
  const meta = items[0] && details(items[0])?.header;
  if (!meta)
    throw new GroveIndexError("not_found", "Unknown job.", {
      hint: "Use an id that submit, sync or a large put returned.",
    });
  return meta;
}

const unsettled = (meta: Header, items: Pick<IngestItem, "state">[]) =>
  items.some(pending) || meta.finish !== undefined;

/** Where a job stands, from the state of its items. Those in `held` wait for another job's item. */
function tally(meta: Header, rows: IngestState[], held?: Set<number>) {
  const count = (state: IngestItem["state"]) => rows.filter((row) => row.state === state).length;
  const failed = count("failed");
  const outcome: IngestJobStatus["outcome"] =
    meta.control ?? (unsettled(meta, rows) ? "running" : failed ? "failed" : "committed");
  const open = rows.filter(pending);
  const next = open.filter((row) => !held?.has(row.sequence)).map((row) => row.retryAt);
  return {
    outcome,
    total: meta.total,
    embedded: count("embedded"),
    committed: count("committed"),
    removed: rows.filter((row) => row.state === "committed" && row.operation === "remove").length,
    superseded: count("superseded"),
    cancelled: count("cancelled"),
    failed,
    nextAt: outcome === "running" ? next.reduce((a, b) => Math.min(a, b), next[0] ?? 0) : undefined,
    /** Whether nothing is left to do here until a later write of the same documents has ended. */
    waits: outcome === "running" && open.length > 0 && next.length === 0,
  };
}

const typed = ({ code, message, hint }: GroveIndexError) => ({ code, message, hint });

function queued(job: string, input: Input, sequence: number): IngestItem {
  return {
    ...input,
    job,
    sequence,
    state: "queued",
    attempts: 0,
    retryAt: 0,
    createdAt: Date.now(),
    stagedBytes: 0,
    details: { input: input.details },
  };
}

/** How long an item waits for a service that was busy or down, when that did not say. */
const busyMs = 10_000;
/** After this long a service that fails is taken to fail because of the item, so its job can end. */
const busyForMs = 24 * 60 * 60_000;

/** The wait before the next try when a service was busy or down, which says nothing about the item. */
function busyFor(error: unknown): number | undefined {
  if (!(error instanceof GroveIndexError)) return;
  const { retryAfterMs, status } = (error.details ?? {}) as Record<string, unknown>;
  const down = error.code === "remote_failed" && typeof status === "number" && status >= 500;
  if (error.code !== "rate_limited" && !down) return;
  return typeof retryAfterMs === "number" ? Math.max(1000, retryAfterMs) : busyMs;
}

function failure(item: IngestItem, error: unknown, now: number) {
  const wait = now - item.createdAt < busyForMs ? busyFor(error) : undefined;
  // The try was charged as it began, in case it ended this process.
  if (wait !== undefined) item.attempts--;
  item.error = typed(
    error instanceof GroveIndexError
      ? error
      : new GroveIndexError("unavailable", "Ingest processing failed."),
  );
  item.state = wait === undefined && item.attempts >= attempts ? "failed" : "queued";
  item.retryAt = item.state === "failed" ? 0 : now + (wait ?? 1000 * 2 ** (item.attempts - 1));
}

// How long finished documents may wait to be recorded together.
const recordMs = 10_000;
// How long the records of a finished job are kept.
const keptMs = 30 * 24 * 60 * 60_000;
// Results read into memory for one fold, unless a single one is larger.
const foldBytes = 64 * 1024 * 1024;

/** Items to process together: those another worker had, and queued ones in groups of a batch. */
function shards(job: string, due: IngestState[], held: Map<number, string>) {
  const groups = new Map<string, number[]>();
  let queued: number[] = [];
  for (const { sequence, attempts, state } of due) {
    if (state === "queued") {
      if (!queued.length || queued.length === INGEST_BATCH_SIZE) {
        queued = [];
        groups.set(`${job}/${sequence}/${attempts}`, queued);
      }
      queued.push(sequence);
    } else {
      const shard = held.get(sequence);
      if (shard === undefined) continue;
      const group = groups.get(shard);
      if (group) group.push(sequence);
      else groups.set(shard, [sequence]);
    }
  }
  return groups;
}

const submission = (inputs: Input[], runId?: string, finish?: unknown) =>
  sortedJson(finish === undefined ? [runId, inputs] : [runId, inputs, finish]);

/** One finite step at a time. The tenant owns wakeups and the lifetime of the object client. */
export class IngestQueue {
  private readonly ledger: IngestLedger;
  private readonly objects?: IngestObjects;
  private readonly results: IngestResults;
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly beatMs?: number;
  private readonly signal?: AbortSignal;

  constructor(
    store: LanceStore,
    options: {
      objects?: IngestObjects;
      now?: () => number;
      ttlMs?: number;
      /** How often a claim is extended while its worker is busy. Without it only the worker extends it. */
      beatMs?: number;
      exclusive?: Exclusive;
      /** Stops a step after its current item and returns the rest to the queue. */
      signal?: AbortSignal;
    } = {},
  ) {
    if (store.usesLease !== !!options.objects)
      throw new RangeError("Ingest storage does not match the store");
    this.ledger = new IngestLedger(store, options.exclusive);
    this.signal = options.signal;
    this.objects = options.objects;
    this.results = options.objects ?? localResults(store.dir);
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 60_000;
    this.beatMs = options.beatMs;
    if (!Number.isSafeInteger(this.ttl) || this.ttl <= 0)
      throw new RangeError("Invalid claim duration");
  }

  /** The id `submit` gives a job, from its content alone. */
  id(inputs: Input[], runId?: string, finish?: unknown) {
    return sha256Hex(submission(inputs, runId, finish));
  }

  async submit(inputs: Input[], runId?: string, finish?: unknown) {
    const json = submission(inputs, runId, finish);
    const job = sha256Hex(json);
    const batch: Input[] = JSON.parse(json)[1];
    if (
      !batch.length ||
      batch.some((item) => item.collection !== batch[0]!.collection || !item.id.isWellFormed())
    )
      throw new GroveIndexError("invalid_input", "Expected ingest items for one collection.");
    await this.ledger.coordinate(job, [], async () => {
      if (await this.ledger.head(job)) return [];
      const last = await this.ledger.last();
      const rows = batch.map((input, i) => queued(job, input, last + i + 1));
      details(rows[0]!).header = {
        total: batch.length,
        ...(finish !== undefined && { finish }),
      };
      return rows;
    });
    return job;
  }

  /** Whether every job is finished, read without becoming the writer. */
  async idle() {
    return !(await this.ledger.openJobs()).length;
  }

  /** The jobs of a collection, or of every one, that still have work and are not paused. */
  async recover(collection?: string) {
    const jobs: string[] = [];
    for (const job of await this.ledger.recover()) {
      const head = await this.head(job);
      if (collection !== undefined && head.collection !== collection) continue;
      if (!header([head]).control) jobs.push(job);
    }
    return jobs;
  }

  private async head(job: string) {
    const head = await this.ledger.head(job);
    header(head ? [head] : []);
    return head!;
  }

  async status(job: string) {
    const rows = await this.ledger.read(job);
    const meta = header(rows);
    const counts: Counts = {};
    for (const row of rows)
      for (const [name, n] of Object.entries(details(row).counts ?? {}))
        counts[name] = (counts[name] ?? 0) + n;
    const unread = rows.flatMap((row) =>
      (details(row).unread ?? []).map(({ code, message }) => ({ id: row.id, code, message })),
    );
    return {
      job,
      collection: rows[0]!.collection,
      ...tally(meta, rows),
      price: meta.price,
      counts,
      unread,
      errors: rows.filter((row) => row.state === "failed").map(({ id, error }) => ({ id, error })),
    };
  }

  private async progress(job: string, held?: Set<number>) {
    return tally(header([await this.head(job)]), await this.ledger.states(job), held);
  }

  async control(job: string, action: "pause" | "resume" | "cancel") {
    const stopped: IngestItem[] = [];
    await this.ledger.coordinate(job, "all", (rows) => {
      const meta = header(rows);
      if (!unsettled(meta, rows) || meta.control === "cancelled") return [];
      if (action !== "cancel") {
        meta.control = action === "pause" ? "paused" : undefined;
        return [rows[0]!];
      }
      meta.control = "cancelled";
      delete meta.finish;
      stopped.push(...rows.filter(pending));
      for (const row of stopped) {
        row.state = "cancelled";
        row.stagedBytes = 0;
      }
      return [...new Set([rows[0]!, ...stopped])];
    });
    await this.discard(stopped);
    return this.status(job);
  }

  /** Deletes the results made for these items, published or not. */
  private async discard(items: IngestItem[]) {
    await several(items, async (item) => {
      const { token } = details(item);
      if (token) await this.results.discard(String(item.sequence), token);
    });
  }

  /** One step of a job. It reads the records it works on, and of the others only their state. */
  async step(job: string, processor: IngestProcessor) {
    const head = await this.head(job);
    const meta = header([head]);
    let rows = await this.ledger.states(job);
    if (meta.control || !unsettled(meta, rows)) return tally(meta, rows);
    await processor.check?.();
    if (await this.outdated(job, rows, processor)) rows = await this.ledger.states(job);
    if (!rows.some(pending)) {
      const unpublished: IngestItem[] = [];
      await this.ledger.coordinate(job, "all", async (current) => {
        const meta = header(current);
        if (meta.control || meta.finish === undefined || current.some(pending)) return [];
        await processor.finish?.(meta.finish, current.map(original));
        delete meta.finish;
        await this.ledger.forget(this.now() - keptMs);
        unpublished.push(...current.filter((row) => row.state !== "committed"));
        return [current[0]!];
      });
      await this.discard(unpublished);
      return this.progress(job);
    }
    if (meta.price === undefined) {
      const price = await processor.price((await this.ledger.read(job)).map(original));
      await this.ledger.coordinate(job, [head.sequence], (current) => {
        const meta = header(current);
        if (meta.control || meta.price !== undefined) return [];
        meta.price = price;
        return current;
      });
    }
    const { staged, held } = await this.publishable(head.collection, rows);
    if (staged.length) {
      const selected = await this.ledger.read(staged.map(({ sequence }) => sequence));
      await this.publish(job, selected, processor);
      return this.progress(job);
    }
    const rest = rows.filter((row) => !held.has(row.sequence));
    if (!rest.some(pending)) return tally(meta, rows, held);
    const retryAt = await this.convert(job, head.sequence, rest, processor);
    const progress = await this.progress(job, held);
    // A live remote renewal need not touch Lance. Back off if the recorded deadline
    // already passed but the shard is still owned.
    if (retryAt !== undefined && progress.nextAt !== undefined && progress.nextAt <= this.now())
      progress.nextAt = retryAt;
    return progress;
  }

  /** The next staged results to commit, and every one that waits for a later write of its document. */
  private async publishable(collection: string, rows: IngestState[]) {
    const embedded = rows.filter((row) => row.state === "embedded");
    const staged: IngestState[] = [];
    const held = new Set<number>();
    for (let i = 0; i < embedded.length && !staged.length; i += INGEST_BATCH_SIZE) {
      const batch = embedded.slice(i, i + INGEST_BATCH_SIZE);
      const later = await this.ledger.later(batch.map((row) => ({ ...row, collection })));
      for (const row of batch)
        if (heldBack(row, later)) held.add(row.sequence);
        else staged.push(row);
    }
    return { staged, held };
  }

  /** Requeue output staged by another version, uncharged. */
  private async outdated(job: string, rows: IngestState[], { versions }: IngestProcessor) {
    if (!versions) return false;
    const old = (row: IngestState) =>
      row.state === "embedded" &&
      (row.format !== versions.format || row.embedder !== versions.embedder);
    const found = rows.filter(old).slice(0, INGEST_BATCH_SIZE);
    if (!found.length) return false;
    const requeued = await this.ledger.coordinate(
      job,
      found.map(({ sequence }) => sequence),
      (current) => {
        const batch = current.filter(old);
        for (const row of batch) {
          release(row);
          row.stagedBytes = 0;
          row.attempts = 0;
          Object.assign(row, versions);
        }
        return batch;
      },
    );
    await this.discard(requeued);
    return true;
  }

  private async publish(job: string, staged: IngestItem[], processor: IngestProcessor) {
    // What is read together fits in memory; one that is too large goes alone.
    let size = 0;
    const over = staged.findIndex((row, i) => {
      size += row.stagedBytes;
      return i > 0 && size > foldBytes;
    });
    const fitting = over < 0 ? staged : staged.slice(0, over);
    const results = new Map<number, Uint8Array>();
    await several(fitting, async (row) => {
      const bytes = await this.results.result(String(row.sequence), details(row).token!);
      if (!bytes) throw new GroveIndexError("unavailable", "Missing staged ingest result.");
      results.set(row.sequence, bytes);
    });
    const sequences = fitting.map(({ sequence }) => sequence);
    await publishCheckpoint(0, sequences.length, async (from, end) => {
      const selected = sequences.slice(from, end);
      try {
        const folded = await this.ledger.fold(
          selected,
          (items) =>
            processor.publish(
              items.map((item) => ({ item: original(item), bytes: results.get(item.sequence)! })),
            ),
          async () => !header([await this.head(job)]).control,
          (item) => {
            item.stagedBytes = 0;
          },
        );
        await this.discard(folded);
        const op = operation();
        for (const row of folded) {
          if (row.state !== "committed") continue;
          op?.add("documents", 1);
          op?.commitLag.push(Math.max(0, this.now() - (details(row).stagedAt ?? 0)) / 1000);
        }
      } catch (error) {
        // One document that no commit can hold must not block the rest of its job.
        if (selected.length > 1 || !(error instanceof CheckpointTooLarge)) throw error;
        const failed = await this.ledger.transition(selected, (item) => {
          item.stagedBytes = 0;
          return {
            state: "failed",
            error: typed(new GroveIndexError("payload_too_large", "Ingest result too large.")),
          };
        });
        await this.discard(failed);
      }
    });
  }

  private async convert(
    job: string,
    first: number,
    rows: IngestState[],
    processor: IngestProcessor,
  ) {
    const now = this.now();
    const due = rows.filter((row) => pending(row) && row.retryAt <= now);
    if (!due.length) return;
    const held = await this.ledger.read(
      due.filter((row) => row.state === "converting").map(({ sequence }) => sequence),
    );
    const owners = new Map(held.map((row) => [row.sequence, details(row).shard!]));
    for (const [shard, sequences] of shards(job, due, owners)) {
      const claim = await this.objects?.acquire(shard, this.ttl);
      if (this.objects && !claim) continue;
      const seen = new Map(due.map((row) => [row.sequence, row]));
      // An item that moved on since it was found due is left to the next step.
      const selected = (await this.ledger.read(sequences)).filter((row) => {
        const before = seen.get(row.sequence)!;
        return row.state === before.state && row.attempts === before.attempts;
      });
      if (selected.length) await this.processShard(job, first, processor, shard, selected, claim);
      return;
    }
    return this.now() + Math.min(1000, this.ttl);
  }

  private async processShard(
    job: string,
    head: number,
    processor: IngestProcessor,
    shard: string,
    selected: IngestItem[],
    claim?: IngestClaim,
  ) {
    const first = selected[0]!;
    const recovering = first.state === "converting";
    // Only items no worker has tried: one that ends the process must be found, and charged, by itself.
    const together =
      !recovering &&
      selected.every((row) => !row.attempts && !row.error) &&
      new Set(selected.map(({ id }) => id)).size === selected.length &&
      processor.together?.(selected.map(original)) === true;
    const token = claim?.token ?? randomUUID();
    const adopted = new Map<number, number>();
    if (recovering) {
      for (const row of selected) {
        const { token: held } = details(row);
        if (row.state !== "converting" || !held) continue;
        const size = await this.results.staged(String(row.sequence), held);
        if (size !== undefined) adopted.set(row.sequence, size);
      }
    }
    // The document that was active when the last worker stopped.
    const active = selected.find((row) => !adopted.has(row.sequence))?.sequence;
    let expiresAt = claim?.expiresAt ?? this.now() + this.ttl;
    const sequences = [head, ...selected.map(({ sequence }) => sequence)];
    const owns = (row: IngestItem) => row.state === "converting" && details(row).token === token;
    const extend = async () => {
      const expired = new GroveIndexError("deadline_exceeded", "Ingest claim expired.");
      if (this.now() >= expiresAt) throw expired;
      if (claim) {
        const extended = await this.objects!.renew(claim, this.ttl);
        if (!extended) throw expired;
        claim = extended;
        expiresAt = extended.expiresAt;
      } else {
        const extended = await this.ledger.coordinate(job, sequences, (current) => {
          if (this.now() >= expiresAt) return [];
          expiresAt = this.now() + this.ttl;
          const held = current.filter(owns);
          for (const row of held) row.retryAt = expiresAt;
          return held;
        });
        if (!extended.length) throw expired;
      }
    };
    let extending: Promise<unknown> = Promise.resolve();
    /** One at a time: each needs what the one before it wrote. */
    const renew = () => {
      const next = extending.then(extend);
      extending = next.catch(() => {});
      return next;
    };
    // The claim lasts while a document or the writer keeps this worker busy.
    const beat =
      this.beatMs === undefined
        ? undefined
        : setInterval(() => renew().catch(() => {}), this.beatMs);
    try {
      const batch = await this.ledger.coordinate(job, sequences, (current) => {
        const { control, price } = header(current);
        if (control || price === undefined || this.now() >= expiresAt) return [];
        const changed: IngestItem[] = [];
        for (const row of current) {
          const before = selected.find((item) => item.sequence === row.sequence);
          if (
            !before ||
            before.state !== row.state ||
            before.attempts !== row.attempts ||
            details(before).token !== details(row).token ||
            row.retryAt > this.now()
          ) {
            if (row.sequence === active) return [];
            continue;
          }
          // Only the first converting row is charged. Its successors are uncharged
          // reservations until the writer records their predecessor.
          if (recovering && row.sequence !== first.sequence && row.sequence <= (active ?? Infinity))
            row.attempts++;
          const size = adopted.get(row.sequence);
          if (size !== undefined) {
            stage(row, size, this.now());
<<<<<<< HEAD
          } else if (recovering && row.sequence !== active) {
            release(row);
            // Any of them may have stopped that worker. An item with an error is tried by itself.
            row.error = typed(new GroveIndexError("deadline_exceeded", "Ingest claim expired."));
          } else if (row.attempts >= attempts) {
=======
          } else if (recovering && row.sequence !== active) release(row);
          else if (row.attempts >= attempts) {
>>>>>>> origin/main
            failure(
              row,
              new GroveIndexError("deadline_exceeded", "Ingest claim expired."),
              this.now(),
            );
          } else {
            if (row.sequence === active) row.attempts++;
            row.state = "converting";
            row.retryAt = expiresAt;
            row.error = undefined;
            Object.assign(details(row), { shard, token });
          }
          changed.push(row);
        }
        return changed;
      });
      const op = operation();
      if (op && recovering && batch.length) op.takeovers++;
      if (!batch.some((row) => row.state === "converting")) return;
      const reserved = batch.filter(owns);
      // Results not yet in the ledger. Each is already stored, and a commit takes much longer than
      // storing one, so they are recorded together; a worker that takes over adopts them.
      type Result =
        { size: number; counts?: Counts; unread?: UnreadDocument[] } | { error: unknown };
      const results = new Map<number, Result>();
      let recorded = this.now();
<<<<<<< HEAD
      const convert = async (item: IngestItem, i: number) => {
=======
      for (const [i, item] of reserved.entries()) {
        if (this.now() >= expiresAt) return;
>>>>>>> origin/main
        const { sequence } = item;
        let result: Result;
        try {
          // Every document but the first is charged as its turn begins.
          const turn = { ...original(item), attempts: item.attempts + (i ? 1 : 0) };
          const made = await processor.process(turn, renew);
          const { bytes, counts, unread } =
            "bytes" in made ? made : { bytes: made, counts: undefined, unread: undefined };
          if (bytes.byteLength > 64 * 1024 * 1024)
            throw new GroveIndexError("payload_too_large", "Ingest result too large.");
          if (!(await this.results.stage(String(sequence), token, bytes)))
            throw new GroveIndexError("unavailable", "Ingest result already exists.");
          result = { size: bytes.byteLength, counts, unread };
        } catch (error) {
          result = { error };
          if (op) {
            op.outcome = error instanceof GroveIndexError ? error.code : "unavailable";
            if (op.outcome === "rate_limited") op.pauses++;
          }
        }
<<<<<<< HEAD
        results.set(sequence, result);
      };
      const size = together ? AT_ONCE : 1;
      for (let from = 0; from < reserved.length; from += size) {
        await several(reserved.slice(from, from + size).entries(), async ([i, item]) => {
          if (this.now() < expiresAt && !(i && this.signal?.aborted)) await convert(item, from + i);
        });
        if (this.now() >= expiresAt) return;
        // After a pause of the process the beat may be late.
        if (claim && expiresAt - this.now() < this.ttl / 2) await renew();
        const more =
          from + size < reserved.length &&
          !this.signal?.aborted &&
          this.now() + this.ttl / 2 < expiresAt;
=======
        if (this.now() >= expiresAt) return;
        // After a pause of the process the beat may be late.
        if (claim && expiresAt - this.now() < this.ttl / 2) await renew();
        results.set(sequence, result);
        const more =
          i + 1 < reserved.length && !this.signal?.aborted && this.now() + this.ttl / 2 < expiresAt;
>>>>>>> origin/main
        if (more && this.now() - recorded < recordMs) continue;
        // The writer can keep this waiting, and refuses it once the claim has run out.
        if (claim) await renew();
        const changed = await this.ledger.coordinate(job, sequences, (current) => {
          const held = current.filter(owns);
          const now = this.now();
          if (!held.some((row) => results.has(row.sequence)) || now >= expiresAt) return [];
          const ended = held.filter((row) => results.has(row.sequence));
          for (const [n, row] of ended.entries()) {
            // Only the first was charged when its turn began.
            if (n) row.attempts++;
            const result = results.get(row.sequence)!;
            if ("error" in result) failure(row, result.error, now);
            else {
              const { size, ...output } = result;
              stage(row, size, now);
              Object.assign(details(row), output);
            }
          }
          const rest = held.filter((row) => !results.has(row.sequence));
          const next = rest[0];
          if (more && next && !header(current).control) {
            next.attempts++;
            return [...ended, next];
          }
          for (const row of rest) release(row);
          return [...ended, ...rest];
        });
        if (!changed.some(owns)) return;
        results.clear();
        recorded = this.now();
      }
    } finally {
      clearInterval(beat);
      await extending;
    }
  }
}
