import { createHash, randomUUID } from "node:crypto";
import type { Price } from "./contract.ts";
import { GroveIndexError } from "./errors.ts";
import {
  INGEST_BATCH_SIZE,
  type IngestInput,
  type IngestItem,
  IngestLedger,
} from "./ingest-ledger.ts";
import type { IngestObjects } from "./ingest-objects.ts";
import type { LanceStore } from "./lance-store.ts";

type Input = Omit<IngestInput, "job">;
type Header = {
  total: number;
  pending?: Input[];
  control?: "paused" | "cancelled";
  price?: Price;
};
type Details = {
  input?: unknown;
  header?: Header;
  shard?: string;
  token?: string;
  output?: string;
};

export interface IngestProcessor {
  /** Price unreadable items as unknown and raise their typed errors in process.
   * A job-wide preflight failure aborts this step before any spend. */
  price(items: IngestItem[]): Promise<Price>;
  process(item: IngestItem, renew: () => Promise<void>): Promise<Uint8Array>;
  /** Called inside the ledger batch. Only stage replay-safe store mutations here. */
  publish(results: { item: IngestItem; bytes: Uint8Array }[]): Promise<void>;
}

const attempts = 3;
const details = (item: IngestItem) => item.details as Details;
const original = (item: IngestItem): IngestItem => ({ ...item, details: details(item).input });
const pending = (item: IngestItem) => ["queued", "converting", "embedded"].includes(item.state);

function clearOutput(row: IngestItem) {
  delete details(row).output;
}

function release(row: IngestItem) {
  row.state = "queued";
  row.retryAt = 0;
  row.attempts--;
}

function header(items: IngestItem[]) {
  const meta = items[0] && details(items[0])?.header;
  if (!meta) throw new GroveIndexError("invalid_input", "Unknown ingest job.");
  return meta;
}

function runnable(items: IngestItem[]) {
  const meta = header(items);
  return !meta.control && !meta.pending && items.some(pending);
}

function queued(job: string, input: Input, sequence: number): IngestItem {
  return {
    ...input,
    job,
    sequence,
    state: "queued",
    attempts: 0,
    retryAt: 0,
    details: { input: input.details },
  };
}

function failure(item: IngestItem, error: unknown, now: number) {
  const typed =
    error instanceof GroveIndexError
      ? error
      : new GroveIndexError("unavailable", "Ingest processing failed.");
  item.error = { code: typed.code, message: typed.message, hint: typed.hint };
  item.state = item.attempts >= attempts ? "failed" : "queued";
  item.retryAt = item.state === "failed" ? 0 : now + 1000 * 2 ** (item.attempts - 1);
}

function canonical(_key: string, value: unknown) {
  if (typeof value !== "object" || !value || Array.isArray(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

/** One finite step at a time. The tenant owns wakeups and the lifetime of the object client. */
export class IngestQueue {
  private readonly ledger: IngestLedger;
  private readonly objects?: IngestObjects;
  private readonly now: () => number;
  private readonly ttl: number;

  constructor(
    store: LanceStore,
    options: { objects?: IngestObjects; now?: () => number; ttlMs?: number } = {},
  ) {
    if (store.usesLease !== !!options.objects)
      throw new RangeError("Ingest storage does not match the store");
    this.ledger = new IngestLedger(store);
    this.objects = options.objects;
    this.now = options.now ?? Date.now;
    this.ttl = options.ttlMs ?? 60_000;
    if (!Number.isSafeInteger(this.ttl) || this.ttl <= 0)
      throw new RangeError("Invalid claim duration");
  }

  async submit(inputs: Input[], requestId?: string) {
    const json = JSON.stringify([requestId, inputs], canonical);
    const job = createHash("sha256").update(json).digest("hex");
    const batch: Input[] = JSON.parse(json)[1];
    if (
      !batch.length ||
      batch.some((item) => item.collection !== batch[0]!.collection || !item.id.isWellFormed())
    )
      throw new GroveIndexError("invalid_input", "Expected ingest items for one collection.");
    await this.ledger.coordinate(job, (rows, last) => {
      if (rows.length) return [];
      const meta: Header = { total: batch.length };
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

  async recover() {
    const jobs: string[] = [];
    const rows = await this.ledger.recover();
    const active = new Set(rows.filter(pending).map((row) => row.job));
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
    const outcome =
      meta.control ?? (rows.some(pending) ? "running" : failed.length ? "failed" : "committed");
    return {
      job,
      outcome,
      total: meta.total,
      price: meta.price,
      embedded: count("embedded"),
      committed: count("committed"),
      superseded: count("superseded"),
      cancelled: count("cancelled"),
      failed: failed.length,
      errors: failed.map(({ id, error }) => ({ id, error })),
      nextAt:
        outcome === "running"
          ? rows.reduce((at, row) => (pending(row) ? Math.min(at, row.retryAt) : at), Infinity)
          : undefined,
    };
  }

  async control(job: string, action: "pause" | "resume" | "cancel") {
    for (;;) {
      const changed = await this.ledger.coordinate(job, (rows) => {
        const meta = header(rows);
        if (!rows.some(pending) || meta.pending) return [];
        if (action !== "cancel") {
          if (meta.control === "cancelled") return [];
          meta.control = action === "pause" ? "paused" : undefined;
          return [rows[0]!];
        }
        meta.control = "cancelled";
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
    const rows = await this.ledger.read(job);
    if (!runnable(rows)) return this.status(job);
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

  private async publish(job: string, staged: IngestItem[], processor: IngestProcessor) {
    const results = new Map<number, Uint8Array>();
    for (const row of staged) {
      const { token, output } = details(row);
      const bytes = this.objects
        ? await this.objects.result(String(row.sequence), token!)
        : Buffer.from(output!, "base64");
      if (!bytes) throw new GroveIndexError("unavailable", "Missing staged ingest result.");
      results.set(row.sequence, bytes);
    }
    await this.ledger.fold(
      [...results.keys()],
      async (items) => {
        await processor.publish(
          items.map((item) => ({ item: original(item), bytes: results.get(item.sequence)! })),
        );
      },
      async () => runnable(await this.ledger.read(job)),
      clearOutput,
    );
  }

  private async convert(job: string, rows: IngestItem[], processor: IngestProcessor) {
    const now = this.now();
    const due = rows.filter((row) => pending(row) && row.retryAt <= now);
    const first = due[0];
    if (!first) return;
    const recovering = first.state === "converting";
    const shard = recovering ? details(first).shard! : `${job}/${first.sequence}/${first.attempts}`;
    const selected = due
      .filter((row) =>
        recovering
          ? row.state === "converting" && details(row).shard === shard
          : row.state === "queued",
      )
      .slice(0, INGEST_BATCH_SIZE);
    let claim = await this.objects?.acquire(shard, this.ttl);
    if (this.objects && !claim) return this.now() + Math.min(1000, this.ttl);
    const token = claim?.token ?? randomUUID();
    let expiresAt = claim?.expiresAt ?? now + this.ttl;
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
          row.retryAt > this.now()
        )
          continue;
        // Only the first item was certain to start before a shard expired. Isolate
        // it on takeover so a stalled processor cannot exhaust its neighbours.
        if (recovering && row.sequence !== first.sequence) release(row);
        else if (row.attempts >= attempts) {
          failure(
            row,
            new GroveIndexError("deadline_exceeded", "Ingest claim expired."),
            this.now(),
          );
        } else {
          row.attempts++;
          row.state = "converting";
          row.retryAt = expiresAt;
          row.error = undefined;
          Object.assign(details(row), { shard, token });
        }
        changed.push(row);
      }
      return changed;
    });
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
    const completed = new Map<number, { output?: string } | { error: unknown }>();
    for (const row of batch) {
      if (row.state !== "converting") continue;
      if (completed.size) {
        if (header(await this.ledger.read([rows[0]!.sequence])).control) break;
        // Fold a slow shard early. Do not charge attempts for untouched rows.
        if (this.now() + this.ttl / 2 >= expiresAt) break;
      }
      if (this.now() >= expiresAt) break;
      try {
        const bytes = await processor.process(original(row), renew);
        if (bytes.byteLength > 64 * 1024 * 1024)
          throw new GroveIndexError("payload_too_large", "Ingest result too large.");
        if (this.objects) {
          if (!(await this.objects.stage(String(row.sequence), token, bytes)))
            throw new GroveIndexError("unavailable", "Ingest result already exists.");
          completed.set(row.sequence, {});
        } else completed.set(row.sequence, { output: Buffer.from(bytes).toString("base64") });
      } catch (error) {
        completed.set(row.sequence, { error });
      }
    }
    if (this.now() >= expiresAt || !completed.size) return;
    if (claim) await renew();
    await this.ledger.coordinate(job, (current) => {
      const changed: IngestItem[] = [];
      for (const row of current) {
        const result = completed.get(row.sequence);
        if (!owns(row)) continue;
        if (!result) release(row);
        else if ("error" in result) failure(row, result.error, this.now());
        else {
          row.state = "embedded";
          row.retryAt = 0;
          details(row).output = result.output;
        }
        changed.push(row);
      }
      return changed;
    });
  }
}
