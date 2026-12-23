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
  createdAt: number;
  /** The size of the result waiting for the writer; 0 when there is none. */
  stagedBytes: number;
  error?: { code: GroveIndexErrorCode | (string & {}); message: string; hint?: string };
}

export type IngestPatch = Partial<
  Pick<IngestItem, "attempts" | "retryAt" | "error" | "details" | "sha256">
> & {
  state?: Exclude<IngestItem["state"], "committed" | "superseded">;
};

const ACTIVE = ["queued", "converting", "embedded"] as const;

/** A settled item is never read again, so it keeps nothing of its document but where that came from. */
function kept({ state, details }: IngestItem): unknown {
  if (ACTIVE.some((active) => active === state)) return details;
  const {
    input,
    output: _output,
    ...rest
  } = (details ?? {}) as {
    input?: { kind?: string; origin?: string; payload?: string };
    output?: string;
  };
  if (!input) return details;
  const { kind, origin, payload } = input;
  return { ...rest, input: { kind, origin, ...(payload && { payload }) } };
}

function encode(item: IngestItem) {
  return {
    ...item,
    sha256: item.sha256 ?? null,
    details: JSON.stringify(kept(item)) ?? null,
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

/** Runs a write when no other handle on the same root is writing. */
export type Exclusive = <T>(work: () => Promise<T>) => Promise<T>;

export class IngestLedger {
  private readonly store: LanceStore;

  private readonly exclusive: Exclusive;

  constructor(store: LanceStore, exclusive: Exclusive = (work) => work()) {
    this.store = store;
    this.exclusive = exclusive;
  }

  async read(filter?: string | number[]) {
    const job = Array.isArray(filter) ? [...filter] : filter;
    if (typeof job === "string" && !job.isWellFormed())
      throw new RangeError("Invalid ingest job identifier");
    if (Array.isArray(job) && job.some((n) => !Number.isSafeInteger(n) || n < 1))
      throw new RangeError("Invalid ingest sequence");
    return (await this.store.ingestRows(job)).map(decode).sort((a, b) => a.sequence - b.sequence);
  }

  /** Items of one collection that have not settled, with the failed ones when asked. */
  async open(collection: string, failed = false) {
    const states = failed ? [...ACTIVE, "failed"] : [...ACTIVE];
    return (await this.store.ingestRows({ collection, states }))
      .map(decode)
      .sort((a, b) => a.sequence - b.sequence);
  }

  /** The items a later one for the same document replaces. */
  superseded(items: IngestItem[]) {
    return this.store.supersededIngest(items);
  }

  /** A direct write under the caller's writer comes after every item already in the ledger. */
  async supersede(collection: string, ids: string[]) {
    for (let i = 0; i < ids.length; i += INGEST_BATCH_SIZE) {
      const rows = (
        await this.store.ingestRows({
          collection,
          ids: ids.slice(i, i + INGEST_BATCH_SIZE),
          states: [...ACTIVE, "failed", "committed"],
        })
      ).map(decode);
      for (let j = 0; j < rows.length; j += INGEST_BATCH_SIZE) {
        await this.store.batch(async () => {
          await this.store.putIngest(
            rows
              .slice(j, j + INGEST_BATCH_SIZE)
              .map((row) => encode({ ...row, state: "superseded" })),
          );
          await this.store.withdrawn();
        });
      }
    }
  }

  /** As `supersede`, for every document of a collection. */
  async supersedeAll(collection: string) {
    const items = await this.open(collection, true);
    for (let i = 0; i < items.length; i += INGEST_BATCH_SIZE)
      await this.supersede(
        collection,
        items.slice(i, i + INGEST_BATCH_SIZE).map(({ id }) => id),
      );
  }

  private write(size: number, stage: () => Promise<IngestItem[]>): Promise<IngestItem[]> {
    if (!size) return Promise.resolve([]);
    if (size > INGEST_BATCH_SIZE) return Promise.reject(new RangeError("Ingest batch too large"));
    return this.exclusive(() => this.commit(size, stage));
  }

  private async commit(size: number, stage: () => Promise<IngestItem[]>) {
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
  coordinate(
    job: string,
    update: (rows: IngestItem[], last: number) => IngestItem[] | Promise<IngestItem[]>,
  ) {
    return this.write(INGEST_BATCH_SIZE, async () => {
      const rows = await this.read(job);
      const changed = await update(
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
        createdAt: Date.now(),
        stagedBytes: 0,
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
    publish: (items: IngestItem[]) => Promise<Map<number, IngestItem["error"]> | void>,
    eligible?: () => Promise<boolean>,
    cleanup?: (item: IngestItem) => void,
  ) {
    const sequences = [...selection];
    return this.write(sequences.length, async () => {
      if (eligible && !(await eligible())) return [];
      const items = (await this.read(sequences)).filter((item) => item.state === "embedded");
      const stale = await this.store.supersededIngest(items);
      const current = items.filter((item) => !stale.has(item.sequence));
      const failed = current.length ? await publish(current) : undefined;
      if (cleanup) for (const item of items) cleanup(item);
      return items.map<IngestItem>((item) => {
        const error = failed?.get(item.sequence);
        if (error) return { ...item, state: "failed", error };
        return { ...item, state: stale.has(item.sequence) ? "superseded" : "committed" };
      });
    });
  }
}
