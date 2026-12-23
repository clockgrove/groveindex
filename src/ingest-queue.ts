import { randomUUID } from "node:crypto";
import { sortedJson } from "./conversion.ts";
import { sha256Hex, type UnreadDocument } from "./source.ts";
import type { IngestJobStatus, Price } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import {
  INGEST_BATCH_SIZE,
  type IngestInput,
  type Exclusive,
  type IngestItem,
  IngestLedger,
} from "./ingest-ledger.ts";
import { CheckpointTooLarge } from "./commit-intent.ts";
import { publishCheckpoint } from "./indexer.ts";
import type { IngestClaim, IngestObjects } from "./ingest-objects.ts";
import type { LanceStore } from "./lance-store.ts";
import { operation } from "./telemetry.ts";

type Input = Omit<IngestInput, "job">;
type Header = {
  total: number;
  pending?: Input[];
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
  output?: string;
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
  /** Called once inside the ledger batch after every item has settled, with the same rules. */
  finish?(finish: unknown, items: IngestItem[]): Promise<void>;
}

const attempts = 3;
const details = (item: IngestItem) => item.details as Details;
const original = (item: IngestItem): IngestItem => ({ ...item, details: details(item).input });
const pending = (item: IngestItem) => ["queued", "converting", "embedded"].includes(item.state);

function clearOutput(row: IngestItem) {
  delete details(row).output;
  row.stagedBytes = 0;
}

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

function runnable(items: IngestItem[]) {
  const meta = header(items);
  return !meta.control && !meta.pending && unsettled(items);
}

const unfinished = (row: IngestItem) => pending(row) || details(row)?.header?.finish !== undefined;

const unsettled = (items: IngestItem[]) =>
  items.some(pending) || header(items).finish !== undefined;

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

function failure(item: IngestItem, error: unknown, now: number) {
  item.error = typed(
    error instanceof GroveIndexError
      ? error
      : new GroveIndexError("unavailable", "Ingest processing failed."),
  );
  item.state = item.attempts >= attempts ? "failed" : "queued";
  item.retryAt = item.state === "failed" ? 0 : now + 1000 * 2 ** (item.attempts - 1);
}

// Four maximum-size local results occupy at most 342 MiB of base64 in Arrow Utf8.
const localBatchSize = 4;
// How long finished documents of a bucket may wait to be recorded together.
const recordMs = 10_000;
// Results read into memory for one fold, unless a single one is larger.
const foldBytes = 64 * 1024 * 1024;

function shards(job: string, due: IngestItem[], limit: number) {
  const groups = new Map<string, IngestItem[]>();
  let queued: IngestItem[] = [];
  for (const row of due) {
    if (row.state === "queued") {
      if (!queued.length || queued.length === limit) {
        queued = [];
        groups.set(`${job}/${row.sequence}/${row.attempts}`, queued);
      }
      queued.push(row);
    } else {
      const shard = details(row).shard!;
      const group = groups.get(shard);
      if (group) group.push(row);
      else groups.set(shard, [row]);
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
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly signal?: AbortSignal;

  constructor(
    store: LanceStore,
    options: {
      objects?: IngestObjects;
      now?: () => number;
      ttlMs?: number;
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
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 60_000;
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
    await this.ledger.coordinate(job, (rows, last) => {
      if (rows.length) return [];
      const meta: Header = { total: batch.length, ...(finish !== undefined && { finish }) };
      // Reserve the entire sequence range in the first commit. A concurrent enqueue must
      // sort after even the missing middle of a submission interrupted between batches.
      const initial = batch
        .slice(0, INGEST_BATCH_SIZE)
        .map((input, i) => queued(job, input, last + i + 1));
      if (batch.length > INGEST_BATCH_SIZE) {
        meta.pending = batch.slice(INGEST_BATCH_SIZE - 1, -1);
        initial[INGEST_BATCH_SIZE - 1] = queued(job, batch.at(-1)!, last + batch.length);
      }
      details(initial[0]!).header = meta;
      return initial;
    });
    if (batch.length > INGEST_BATCH_SIZE) await this.complete(job);
    return job;
  }

  private async complete(job: string) {
    for (;;) {
      const changed = await this.ledger.coordinate(job, (rows) => {
        const meta = header(rows);
        if (!meta.pending) return [];
        const start = rows.at(-1)!.sequence - meta.pending.length;
        const added = meta.pending
          .splice(0, INGEST_BATCH_SIZE - 1)
          .map((input, i) => queued(job, input, start + i));
        if (!meta.pending.length) delete meta.pending;
        return [rows[0]!, ...added];
      });
      if (!changed.length || !header(changed).pending) return;
    }
  }

  /** Whether every job is finished, read without becoming the writer. */
  async idle() {
    return !(await this.ledger.read()).some(unfinished);
  }

  async recover() {
    const jobs: string[] = [];
    const rows = await this.ledger.recover();
    const active = new Set(rows.filter(unfinished).map((row) => row.job));
    for (const row of rows) {
      if (!active.has(row.job)) continue;
      const meta = details(row)?.header;
      if (!meta) continue;
      if (meta.pending) await this.complete(row.job);
      if (meta.control === "cancelled") await this.control(row.job, "cancel");
      else if (!meta.control) jobs.push(row.job);
    }
    return jobs;
  }

  async status(job: string) {
    const rows = await this.ledger.read(job);
    const meta = header(rows);
    const count = (state: IngestItem["state"]) => rows.filter((row) => row.state === state).length;
    const failed = rows.filter((row) => row.state === "failed");
    const outcome: IngestJobStatus["outcome"] =
      meta.control ?? (unsettled(rows) ? "running" : failed.length ? "failed" : "committed");
    const counts: Counts = {};
    for (const row of rows)
      for (const [name, n] of Object.entries(details(row).counts ?? {}))
        counts[name] = (counts[name] ?? 0) + n;
    const unread = rows.flatMap((row) =>
      (details(row).unread ?? []).map(({ code, message }) => ({ id: row.id, code, message })),
    );
    const next = rows.filter(pending).map((row) => row.retryAt);
    return {
      job,
      collection: rows[0]!.collection,
      outcome,
      total: meta.total,
      price: meta.price,
      counts,
      unread,
      embedded: count("embedded"),
      committed: count("committed"),
      removed: rows.filter((row) => row.state === "committed" && row.operation === "remove").length,
      superseded: count("superseded"),
      cancelled: count("cancelled"),
      failed: failed.length,
      errors: failed.map(({ id, error }) => ({ id, error })),
      nextAt:
        outcome === "running" ? next.reduce((a, b) => Math.min(a, b), next[0] ?? 0) : undefined,
    };
  }

  async control(job: string, action: "pause" | "resume" | "cancel") {
    for (;;) {
      const changed = await this.ledger.coordinate(job, (rows) => {
        const meta = header(rows);
        if (!unsettled(rows) || meta.pending) return [];
        if (action !== "cancel") {
          if (meta.control === "cancelled") return [];
          meta.control = action === "pause" ? "paused" : undefined;
          return [rows[0]!];
        }
        meta.control = "cancelled";
        delete meta.finish;
        const batch = rows.filter(pending).slice(0, INGEST_BATCH_SIZE - 1);
        for (const row of batch) {
          row.state = "cancelled";
          clearOutput(row);
        }
        return [...new Set([rows[0]!, ...batch])];
      });
      if (action !== "cancel" || !changed.length) return this.status(job);
    }
  }

  async step(job: string, processor: IngestProcessor) {
    let rows = await this.ledger.read(job);
    if (!runnable(rows)) return this.status(job);
    await processor.check?.();
    if (await this.outdated(job, rows, processor)) rows = await this.ledger.read(job);
    if (!rows.some(pending)) {
      await this.ledger.coordinate(job, async (current) => {
        if (!runnable(current) || current.some(pending)) return [];
        const meta = header(current);
        await processor.finish?.(meta.finish, current.map(original));
        delete meta.finish;
        return [current[0]!];
      });
      return this.status(job);
    }
    if (header(rows).price === undefined) {
      const price = await processor.price(rows.map(original));
      await this.ledger.coordinate(job, (current) => {
        if (!runnable(current) || header(current).price !== undefined) return [];
        header(current).price = price;
        return [current[0]!];
      });
    }
    const staged = rows.filter((row) => row.state === "embedded").slice(0, INGEST_BATCH_SIZE);
    if (staged.length) {
      await this.publish(job, staged, processor);
      return this.status(job);
    }
    const retryAt = await this.convert(job, rows, processor);
    const status = await this.status(job);
    // A live remote renewal need not touch Lance. Back off if the recorded deadline
    // already passed but the shard is still owned.
    if (retryAt !== undefined && status.nextAt !== undefined && status.nextAt <= this.now())
      status.nextAt = retryAt;
    return status;
  }

  /** Requeue output staged by another version, uncharged. */
  private async outdated(job: string, rows: IngestItem[], { versions }: IngestProcessor) {
    if (!versions) return false;
    const old = (row: IngestItem) =>
      row.state === "embedded" &&
      (row.format !== versions.format || row.embedder !== versions.embedder);
    if (!rows.some(old)) return false;
    await this.ledger.coordinate(job, (current) => {
      const batch = current.filter(old).slice(0, INGEST_BATCH_SIZE);
      for (const row of batch) {
        release(row);
        clearOutput(row);
        row.attempts = 0;
        Object.assign(row, versions);
      }
      return batch;
    });
    return true;
  }

  private async publish(job: string, staged: IngestItem[], processor: IngestProcessor) {
    const results = new Map<number, Uint8Array>();
    let size = 0;
    for (const row of staged) {
      const { token, output } = details(row);
      const bytes = this.objects
        ? await this.objects.result(String(row.sequence), token!)
        : Buffer.from(output!, "base64");
      if (!bytes) throw new GroveIndexError("unavailable", "Missing staged ingest result.");
      if (results.size && size + bytes.byteLength > foldBytes) break;
      results.set(row.sequence, bytes);
      size += bytes.byteLength;
    }
    const sequences = [...results.keys()];
    await publishCheckpoint(0, sequences.length, async (from, end) => {
      const selected = sequences.slice(from, end);
      try {
        const folded = await this.ledger.fold(
          selected,
          (items) =>
            processor.publish(
              items.map((item) => ({ item: original(item), bytes: results.get(item.sequence)! })),
            ),
          async () => runnable(await this.ledger.read(job)),
          clearOutput,
        );
        const op = operation();
        for (const row of folded) {
          if (row.state !== "committed") continue;
          op?.add("documents", 1);
          op?.commitLag.push(Math.max(0, this.now() - (details(row).stagedAt ?? 0)) / 1000);
        }
      } catch (error) {
        // One document that no commit can hold must not block the rest of its job.
        if (selected.length > 1 || !(error instanceof CheckpointTooLarge)) throw error;
        await this.ledger.transition(selected, (item) => {
          clearOutput(item);
          return {
            state: "failed",
            details: item.details,
            error: typed(new GroveIndexError("payload_too_large", "Ingest result too large.")),
          };
        });
      }
    });
  }

  private async convert(job: string, rows: IngestItem[], processor: IngestProcessor) {
    const now = this.now();
    const due = rows.filter((row) => pending(row) && row.retryAt <= now);
    if (!due.length) return;
    const limit = this.objects ? INGEST_BATCH_SIZE : localBatchSize;
    for (const [shard, selected] of shards(job, due, limit)) {
      const claim = await this.objects?.acquire(shard, this.ttl);
      if (this.objects && !claim) continue;
      await this.processShard(job, processor, shard, selected, claim);
      return;
    }
    return this.now() + Math.min(1000, this.ttl);
  }

  private async processShard(
    job: string,
    processor: IngestProcessor,
    shard: string,
    selected: IngestItem[],
    claim?: IngestClaim,
  ) {
    const first = selected[0]!;
    const recovering = first.state === "converting";
    const token = claim?.token ?? randomUUID();
    const adopted = new Map<number, number>();
    if (recovering && this.objects) {
      for (const row of selected) {
        const { token: held } = details(row);
        if (row.state !== "converting" || !held) continue;
        const size = await this.objects.staged(String(row.sequence), held);
        if (size !== undefined) adopted.set(row.sequence, size);
      }
    }
    // The document that was active when the last worker stopped.
    const active = selected.find((row) => !adopted.has(row.sequence))?.sequence;
    let expiresAt = claim?.expiresAt ?? this.now() + this.ttl;
    const batch = await this.ledger.coordinate(job, (current) => {
      if (!runnable(current) || header(current).price === undefined || this.now() >= expiresAt)
        return [];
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
        } else if (recovering && row.sequence !== active) release(row);
        else if (row.attempts >= attempts) {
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
    const owns = (row: IngestItem) => row.state === "converting" && details(row).token === token;
    const renew = async () => {
      const expired = new GroveIndexError("deadline_exceeded", "Ingest claim expired.");
      if (this.now() >= expiresAt) throw expired;
      if (claim) {
        const extended = await this.objects!.renew(claim, this.ttl);
        if (!extended) throw expired;
        claim = extended;
        expiresAt = extended.expiresAt;
      } else {
        const extended = await this.ledger.coordinate(job, (current) => {
          if (this.now() >= expiresAt) return [];
          expiresAt = this.now() + this.ttl;
          const held = current.filter(owns);
          for (const row of held) row.retryAt = expiresAt;
          return held;
        });
        if (!extended.length) throw expired;
      }
    };
    const reserved = batch.filter(owns);
    // Results not yet in the ledger. In a bucket each is already an object, and a commit takes
    // seconds, so they are recorded together; a worker that takes over adopts the objects.
    type Result =
      | { size: number; output?: string; counts?: Counts; unread?: UnreadDocument[] }
      | { error: unknown };
    const results = new Map<number, Result>();
    let recorded = this.now();
    for (const [i, item] of reserved.entries()) {
      if (this.now() >= expiresAt) return;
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
        if (this.objects) {
          if (!(await this.objects.stage(String(sequence), token, bytes)))
            throw new GroveIndexError("unavailable", "Ingest result already exists.");
          result = { size: bytes.byteLength, counts, unread };
        } else
          result = {
            size: bytes.byteLength,
            output: Buffer.from(bytes).toString("base64"),
            counts,
            unread,
          };
      } catch (error) {
        result = { error };
        if (op) {
          op.outcome = error instanceof GroveIndexError ? error.code : "unavailable";
          if (op.outcome === "rate_limited") op.pauses++;
        }
      }
      if (this.now() >= expiresAt) return;
      if (claim) await renew();
      results.set(sequence, result);
      const more =
        i + 1 < reserved.length && !this.signal?.aborted && this.now() + this.ttl / 2 < expiresAt;
      if (more && this.objects && this.now() - recorded < recordMs) continue;
      const changed = await this.ledger.coordinate(job, (current) => {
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
  }
}
