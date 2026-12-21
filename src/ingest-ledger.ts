import type { GroveIndexErrorCode } from "./errors.ts";
import type { LanceStore } from "./lance-store.ts";
import { acquireWriteLock } from "./lock.ts";

export const INGEST_BATCH_SIZE = 64;

export interface IngestInput {
  job: string;
  collection: string;
  id: string;
  operation: "put" | "remove";
  format: string;
  embedder: string;
  sha256?: string;
  details?: unknown;
}

export interface IngestItem extends IngestInput {
  sequence: number;
  state: "queued" | "converting" | "embedded" | "committed" | "failed" | "superseded" | "cancelled";
  attempts: number;
  retryAt: number;
  error?: { code: GroveIndexErrorCode; message: string; hint?: string };
}

export type IngestPatch = Partial<
  Pick<IngestItem, "attempts" | "retryAt" | "error" | "details" | "sha256">
> & {
  state?: Exclude<IngestItem["state"], "committed" | "superseded">;
};

function encode(item: IngestItem) {
  return {
    ...item,
    sha256: item.sha256 ?? null,
    details: JSON.stringify(item.details) ?? null,
    error: JSON.stringify(item.error) ?? null,
  };
}

function decode(row: Record<string, unknown>): IngestItem {
  const { sha256, details, error, ...item } = row;
  return {
    ...item,
    ...(sha256 != null && { sha256 }),
    ...(details != null && { details: JSON.parse(String(details)) }),
    ...(error != null && { error: JSON.parse(String(error)) }),
  } as IngestItem;
}

export class IngestLedger {
  private readonly store: LanceStore;

  constructor(store: LanceStore) {
    this.store = store;
  }

  async read(filter?: string | number[]) {
    const job = Array.isArray(filter) ? [...filter] : filter;
    if (typeof job === "string" && !job.isWellFormed())
      throw new RangeError("Invalid ingest job identifier");
    if (Array.isArray(job) && job.some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new RangeError("Invalid ingest sequence");
    return (await this.store.ingestRows(job)).map(decode).sort((a, b) => a.sequence - b.sequence);
  }

  private async write(size: number, stage: () => Promise<IngestItem[]>) {
    if (!size) return [];
    if (size > INGEST_BATCH_SIZE) throw new RangeError("Ingest batch too large");
    const lock = await (this.store.usesLease
      ? this.store.writerSlot()
      : acquireWriteLock(this.store.dir));
    try {
      let changed: IngestItem[] = [];
      await this.store.batch(async () => {
        changed = await stage();
        if (changed.length > size) throw new RangeError("Ingest batch too large");
        await this.store.putIngest(changed.map(encode));
      });
      return changed;
    } finally {
      await lock.release();
    }
  }

  /** Recover any pending intent before discovering work, even on an otherwise idle server. */
  async recover() {
    await this.write(1, async () => []);
    return this.read();
  }

  /** Serialize job identity checks and metadata updates with item transitions and publication. */
  coordinate(job: string, update: (rows: IngestItem[], last: number) => IngestItem[]) {
    return this.write(INGEST_BATCH_SIZE, async () => {
      const rows = await this.read(job);
      const changed = update(
        rows,
        rows.length ? rows.at(-1)!.sequence : await this.store.lastIngestSequence(),
      );
      for (const item of changed) {
        if (item.job !== job || !item.collection.isWellFormed() || !item.id.isWellFormed())
          throw new RangeError("Invalid ingest identifier");
        if (!Number.isSafeInteger(item.sequence) || item.sequence < 1)
          throw new RangeError("Invalid ingest sequence");
      }
      return changed;
    });
  }

  async enqueue(batch: IngestInput[]) {
    const inputs = structuredClone(batch);
    for (const { job, collection, id } of inputs) {
      if (!job.isWellFormed() || !collection.isWellFormed() || !id.isWellFormed())
        throw new RangeError("Invalid ingest identifier");
    }
    return this.write(inputs.length, async () => {
      let sequence = await this.store.lastIngestSequence();
      if (!Number.isSafeInteger(sequence + inputs.length))
        throw new RangeError("Ingest sequence exhausted");
      return inputs.map<IngestItem>((input) => ({
        ...input,
        sequence: ++sequence,
        state: "queued",
        attempts: 0,
        retryAt: 0,
      }));
    });
  }

  transition(selection: number[], update: (item: IngestItem) => IngestPatch | undefined) {
    const sequences = [...selection];
    return this.write(sequences.length, async () => {
      const changed: IngestItem[] = [];
      for (const item of await this.read(sequences)) {
        if (item.state !== "queued" && item.state !== "converting" && item.state !== "embedded")
          continue;
        const patch = update(item);
        if (patch) changed.push({ ...item, ...patch });
      }
      return changed;
    });
  }

  /** Publish index mutations first so even a local retry can replay an interrupted fold. */
  fold(
    selection: number[],
    publish: (items: IngestItem[]) => Promise<void>,
    eligible?: () => Promise<boolean>,
    cleanup?: (item: IngestItem) => void,
  ) {
    const sequences = [...selection];
    return this.write(sequences.length, async () => {
      if (eligible && !(await eligible())) return [];
      const items = (await this.read(sequences)).filter((item) => item.state === "embedded");
      const stale = await this.store.supersededIngest(items);
      const current = items.filter((item) => !stale.has(item.sequence));
      if (current.length) await publish(current);
      if (cleanup) for (const item of items) cleanup(item);
      return items.map<IngestItem>((item) => ({
        ...item,
        state: stale.has(item.sequence) ? "superseded" : "committed",
      }));
    });
  }
}
