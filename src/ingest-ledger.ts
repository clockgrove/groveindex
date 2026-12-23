import type { GroveIndexErrorCode } from "./errors.ts";
import type { LanceStore } from "./lance-store.ts";
import { acquireWriteLock } from "./lock.ts";
import type { FieldValue } from "./store.ts";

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

export const ACTIVE = ["queued", "converting", "embedded"] as const;

const active = (state: unknown) => ACTIVE.some((name) => name === state);

/** Whether a record is still needed: its item has not settled, or its job has a last step to do. */
export const isOpen = (state: unknown, details: unknown) =>
  active(state) ||
  (details as { header?: { finish?: unknown } } | undefined)?.header?.finish !== undefined;

/**
 * Whether an item is held back for a later one of its document that is still open. A removal is
 * not: whatever becomes of the later write, the version before it was to go.
 */
export const heldBack = (
  { sequence, operation }: Pick<IngestItem, "sequence" | "operation">,
  later: Map<number, "replaced" | "waits">,
) => operation === "put" && later.get(sequence) === "waits";

/** What an open put's input says of its document's fields, so that a write by them reaches it too. */
export interface QueuedFields {
  origin: string;
  /** As sent, with every patch since. */
  fields?: Record<string, FieldValue>;
  /** What to set once it is indexed. */
  patch?: Record<string, FieldValue>;
}

/** What a job's progress is told from, without what its items hold. */
export type IngestState = Pick<
  IngestItem,
  "sequence" | "id" | "operation" | "state" | "attempts" | "retryAt" | "format" | "embedder"
>;

/** A settled item is never read again, so it keeps nothing of its document but where that came from. */
function kept({ state, details }: IngestItem): unknown {
  if (active(state)) return details;
  const { input, ...rest } = (details ?? {}) as {
    input?: { kind?: string; origin?: string; payload?: string };
  };
  if (!input) return details;
  const { kind, origin, payload } = input;
  return { ...rest, input: { kind, origin, ...(payload && { payload }) } };
}

function encode(item: IngestItem) {
  return {
    ...item,
    open: Number(isOpen(item.state, item.details)),
    sha256: item.sha256 ?? null,
    details: JSON.stringify(kept(item)) ?? null,
    error: JSON.stringify(item.error) ?? null,
  };
}

function decode(row: Record<string, unknown>): IngestItem {
  const { sha256, details, error, open: _open, ...item } = row;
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

  /** The first record of a job, which says what the whole job is. */
  async head(job: string): Promise<IngestItem | undefined> {
    if (!job.isWellFormed()) throw new RangeError("Invalid ingest job identifier");
    const row = await this.store.ingestHead(job);
    return row && decode(row);
  }

  states(job: string): Promise<IngestState[]> {
    return this.store.ingestStates(job);
  }

  /** Jobs that still have something to do, in the order they were sent. */
  openJobs(): Promise<string[]> {
    return this.store.openIngestJobs();
  }

  /** Whether a removal of this item's document, sent before it, has yet to be committed. */
  async removedBefore({ collection, id, sequence }: IngestItem) {
    const rows = await this.store.ingestRows({ collection, ids: [id], states: [...ACTIVE] });
    return rows.map(decode).some((row) => row.operation === "remove" && row.sequence < sequence);
  }

  /** Items of one collection that have not settled, with the failed ones when asked. */
  async open(collection: string, o: { failed?: boolean; ids?: string[] } = {}) {
    const states = o.failed ? [...ACTIVE, "failed"] : [...ACTIVE];
    const rows: IngestItem[] = [];
    // In groups, so that no question to the table grows with the request.
    for (let i = 0; i < (o.ids?.length ?? 1); i += 256) {
      const ids = o.ids?.slice(i, i + 256);
      const found = await this.store.ingestRows({ collection, states, ...(ids && { ids }) });
      rows.push(...found.map(decode));
    }
    return rows.sort((a, b) => a.sequence - b.sequence);
  }

  /** Of these items, those a later one for the same document replaced, and those that wait for one. */
  later(items: Pick<IngestItem, "collection" | "id" | "sequence">[]) {
    return this.store.laterIngest(items);
  }

  /**
   * Within the caller's batch, takes these items back. With `fields` they stay, and get those fields
   * once they are committed.
   */
  async amend(items: IngestItem[], fields?: Record<string, FieldValue>) {
    if (!items.length) return;
    await this.store.putIngest(
      items.map((item) => {
        if (!fields) return encode({ ...item, state: "superseded" });
        const details = item.details as { input: QueuedFields };
        const { input } = details;
        const known = input.fields && { fields: { ...input.fields, ...fields } };
        const patch = { ...input.patch, ...fields };
        return encode({ ...item, details: { ...details, input: { ...input, ...known, patch } } });
      }),
    );
    if (!fields) await this.store.withdrawn();
  }

  /**
   * A direct write under the caller's writer comes after every item already in the ledger. Answers
   * how many documents were still queued.
   */
  async supersede(collection: string, ids: string[]): Promise<number> {
    const queued = new Set<string>();
    for (let i = 0; i < ids.length; i += INGEST_BATCH_SIZE) {
      const rows = (
        await this.store.ingestRows({
          collection,
          ids: ids.slice(i, i + INGEST_BATCH_SIZE),
          states: [...ACTIVE, "failed", "committed"],
        })
      ).map(decode);
      for (const row of rows) if (active(row.state)) queued.add(row.id);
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
    return queued.size;
  }

  /** As `supersede`, for every document of a collection. */
  async supersedeAll(collection: string): Promise<number> {
    const items = await this.open(collection, { failed: true });
    let queued = 0;
    for (let i = 0; i < items.length; i += INGEST_BATCH_SIZE)
      queued += await this.supersede(
        collection,
        items.slice(i, i + INGEST_BATCH_SIZE).map(({ id }) => id),
      );
    return queued;
  }

  private write(size: number, stage: () => Promise<IngestItem[]>): Promise<IngestItem[]> {
    if (!size) return Promise.resolve([]);
    if (size > INGEST_BATCH_SIZE) return Promise.reject(new RangeError("Ingest batch too large"));
    return this.exclusive(() => this.commit(stage));
  }

  private async commit(stage: () => Promise<IngestItem[]>) {
    const lock = await (this.store.usesLease
      ? this.store.writerSlot()
      : acquireWriteLock(this.store.dir));
    try {
      let changed: IngestItem[] = [];
      await this.store.batch(async () => {
        changed = await stage();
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
    return this.openJobs();
  }

  /**
   * Drops the records of jobs sent before `cutoff` that have ended. One stays while an earlier job
   * is open: it says that the earlier job's documents were replaced. So does the last, which the
   * next one is numbered after.
   */
  async forget(cutoff: number) {
    const [oldest] = await this.openJobs();
    const before = oldest === undefined ? undefined : (await this.head(oldest))?.sequence;
    await this.store.forgetIngest(cutoff, before ?? (await this.store.lastIngestSequence()));
  }

  /**
   * Serialize job identity checks and metadata updates with item transitions and publication.
   * `update` gets the records of these sequences, or all of the job's.
   */
  coordinate(
    job: string,
    sequences: number[] | "all",
    update: (rows: IngestItem[]) => IngestItem[] | Promise<IngestItem[]>,
  ) {
    return this.exclusive(() =>
      this.commit(async () => {
        const rows = await this.read(sequences === "all" ? job : [...new Set(sequences)]);
        const changed = await update(rows.filter((row) => row.job === job));
        for (const item of changed) {
          if (item.job !== job || !item.collection.isWellFormed() || !item.id.isWellFormed())
            throw new RangeError("Invalid ingest identifier");
          if (!Number.isSafeInteger(item.sequence) || item.sequence < 1)
            throw new RangeError("Invalid ingest sequence");
        }
        return changed;
      }),
    );
  }

  last() {
    return this.store.lastIngestSequence();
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

  /**
   * Publish index mutations first so even a local retry can replay an interrupted fold. A put
   * stays as it is while a later item for its document is open: that one may be a correction of
   * it, and only when it fails is this one the last good write.
   */
  fold(
    selection: number[],
    publish: (items: IngestItem[]) => Promise<Map<number, IngestItem["error"]> | void>,
    eligible?: () => Promise<boolean>,
    cleanup?: (item: IngestItem) => void,
  ) {
    const sequences = [...selection];
    return this.write(sequences.length, async () => {
      if (eligible && !(await eligible())) return [];
      const staged = (await this.read(sequences)).filter((item) => item.state === "embedded");
      const later = await this.later(staged);
      const items = staged.filter((item) => !heldBack(item, later));
      const current = items.filter((item) => later.get(item.sequence) !== "replaced");
      const failed = current.length ? await publish(current) : undefined;
      if (cleanup) for (const item of items) cleanup(item);
      return items.map<IngestItem>((item) => {
        const error = failed?.get(item.sequence);
        if (error) return { ...item, state: "failed", error };
        return {
          ...item,
          state: later.get(item.sequence) === "replaced" ? "superseded" : "committed",
        };
      });
    });
  }
}
