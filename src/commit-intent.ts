import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { S3ServiceException } from "@aws-sdk/client-s3";
import type { Connection, Table } from "@lancedb/lancedb";
import { z } from "zod";
import {
  checkFormat,
  FORMAT_TABLE,
  formatStep,
  type IndexFormat,
  verifyFormatCreation,
} from "./index-format.ts";
import { GroveIndexError } from "./errors.ts";
import { halfMade } from "./half-made.ts";
import { type S3Lease, s3Root } from "./lease.ts";
import { dropS3Object, listS3Objects, putS3Object, readS3Object } from "./s3-request.ts";

const maxBytes = 64 * 1024 * 1024;
const head = "_groveindex/checkpoint.json";
const tableName = z.string().regex(/^[a-z][a-z0-9_]*$/);
// z.json() silently strips own __proto__ keys, including nested ones.
function validateKeys(value: unknown) {
  if (!value || typeof value !== "object") return;
  if (Object.hasOwn(value, "__proto__")) throw new Error("Unsupported JSON key __proto__");
  for (const child of Object.values(value)) validateKeys(child);
}

const step = z.strictObject({
  table: tableName,
  kind: z.enum(["create", "update", "fields", "merge", "delete", "upkeep"]),
  payload: z.preprocess((value) => {
    validateKeys(value);
    return value;
  }, z.json()),
  /** The rows a merge deletes unless it writes them again. */
  replaces: z.string().optional(),
});
export type CommitStep = z.infer<typeof step>;
const chunkBytes = 16 * 1024 * 1024;
const maxChunks = 64;
const storedStep = step
  .extend({
    chunks: z
      .array(
        z.strictObject({
          bytes: z.int().positive().max(chunkBytes),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .min(1)
      .max(maxChunks)
      .optional(),
  })
  .refine((s) => !s.chunks || (s.kind === "merge" && s.payload === null));

function payloadKey(id: string, index: number, part: number) {
  return `_groveindex/payloads/${id}/${index}/${part}`;
}

// Newline-delimited JSON lets replay decode a single record at a time.
function* encode(records: Extract<CommitStep["payload"], unknown[]>) {
  let chunk = Buffer.allocUnsafe(chunkBytes);
  let used = 0;
  for (const record of records) {
    const bytes = Buffer.from(JSON.stringify(record) + "\n");
    for (let offset = 0; offset < bytes.length; ) {
      const copied = bytes.copy(chunk, used, offset);
      used += copied;
      offset += copied;
      if (used === chunkBytes) {
        yield chunk;
        chunk = Buffer.allocUnsafe(chunkBytes);
        used = 0;
      }
    }
  }
  if (used) yield chunk.subarray(0, used);
}

const layout = z.strictObject({
  embedders: z.array(
    z.strictObject({ id: z.string(), revision: z.string(), dimension: z.int().positive() }),
  ),
  fields: z.record(z.string(), z.enum(["string", "strings", "number", "version"])),
});
export type CommitLayout = z.infer<typeof layout>;

const batch = z
  .strictObject({
    batchId: z.uuid(),
    epoch: z.int().positive(),
    tables: z.array(tableName),
    steps: z.array(storedStep).nonempty(),
    layout: layout.optional(),
    next: z.int().nonnegative(),
  })
  .refine(
    ({ tables, steps, next }) =>
      next < steps.length &&
      JSON.stringify(tables) === JSON.stringify([...new Set(steps.map((s) => s.table))]),
  );
const version = z.object({
  version: z.int().nonnegative(),
  epoch: z.int().nonnegative(),
  batchId: z.uuid(),
});
const checkpoint = z
  .strictObject({
    epoch: z.int().positive(),
    versions: z.record(tableName, version),
    pending: batch.optional(),
  })
  .refine(
    ({ epoch, versions, pending }) =>
      Object.values(versions).every((v) => v.epoch <= epoch) &&
      (!pending ||
        (pending.epoch <= epoch && pending.tables.every((name) => Object.hasOwn(versions, name)))),
  );
type Checkpoint = z.infer<typeof checkpoint>;

/** No intent was published. The holder can stage smaller groups safely. */
export class CheckpointTooLarge extends Error {}

// A valid intent must fit even after every tracked table has been restored
// and the pending step counter and lease epoch have grown.
function checkCapacity(versions: Checkpoint["versions"], pending: z.infer<typeof batch>) {
  const max = Number.MAX_SAFE_INTEGER;
  const largest = {
    epoch: max,
    pending: { ...pending, next: max },
    versions: Object.fromEntries(
      Object.keys(versions).map((name) => [
        name,
        {
          epoch: max,
          version: max,
          batchId: pending.batchId,
        },
      ]),
    ),
  };
  let bytes = Buffer.byteLength(
    JSON.stringify({
      ...largest,
      pending: { ...largest.pending, steps: [] },
    }),
  );
  for (const [i, operation] of pending.steps.entries()) {
    if (i) bytes++;
    if (Array.isArray(operation.payload)) {
      bytes += Buffer.byteLength(JSON.stringify({ ...operation, payload: [] }));
      for (const [j, record] of operation.payload.entries()) {
        bytes += (j ? 1 : 0) + Buffer.byteLength(JSON.stringify(record));
        if (bytes > maxBytes) return false;
      }
    } else bytes += Buffer.byteLength(JSON.stringify(operation));
  }
  return bytes <= maxBytes;
}

const deadlineExceeded = () => new Error("Lance commit deadline exceeded");

async function capped<T>(ms: number, operation: () => Promise<T>): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(deadlineExceeded()), ms);
  try {
    return await Promise.race([operation(), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

type Apply = (
  step: CommitStep,
  guard: () => number,
  layout?: CommitLayout,
) => Promise<boolean | number>;

/** The error when the lease goes after some of a write is saved: unlike `store_locked`, not safe to send again unseen. */
export const savedInPart = (then: string, cause: GroveIndexError) =>
  new GroveIndexError("unavailable", "The write lease was lost during a write.", {
    hint: `Part of the write may be saved. ${then}`,
    cause,
  });

/**
 * One instance per serialized writer. The adopter validates payloads against its
 * schema and applies exactly one idempotent mutation per step, or any number of versions that change
 * no data in an "upkeep" step. Only the format record is created populated.
 *
 * The checkpoint is saved with the intent and at the end. In between, a crash leaves tables ahead of
 * it. The next writer restores those and replays the steps.
 * Call guard immediately before native dispatch, after any awaits. Return the version the step
 * committed, true to have the journal look it up, or false for a no-op.
 * Abandon the instance on failure: an uncancellable native commit may still land.
 */
export class CommitJournal {
  private readonly root: ReturnType<typeof s3Root>;
  private readonly lease: S3Lease;
  private readonly db: Connection;
  private readonly apply: Apply;
  private readonly readFormat?: () => Promise<IndexFormat | undefined>;
  private readonly restored?: (name: string) => void;
  /** Whether a table may be written beside others of its kind. */
  private readonly apart?: (name: string) => boolean;
  private etag?: string;
  private writtenAt = 0;
  private active = false;
  private epoch = 0;
  /** The record as the last call left it, while every table is known to be as it says. */
  private settled?: Checkpoint;

  constructor(
    uri: string,
    options: Record<string, string>,
    lease: S3Lease,
    db: Connection,
    apply: Apply,
    readFormat?: () => Promise<IndexFormat | undefined>,
    restored?: (name: string) => void,
    apart?: (name: string) => boolean,
  ) {
    this.root = s3Root(uri, options);
    this.lease = lease;
    this.db = db;
    this.apply = apply;
    this.readFormat = readFormat;
    this.restored = restored;
    this.apart = apart;
  }

  destroy() {
    this.root.client.destroy();
    this.lease.destroy();
  }

  private async get(key: string, limit: number) {
    const object = await readS3Object(this.root, key, limit);
    if (!object.bytes.length) throw new Error("Invalid S3 checkpoint");
    return object;
  }

  private async load(): Promise<Checkpoint> {
    try {
      const { bytes, ETag } = await this.get(head, maxBytes);
      const value = checkpoint.parse(JSON.parse(bytes.toString()));
      if (value.epoch > this.epoch) throw new Error("Stale lease epoch");
      // Object stores take about one write a second to a key, and another writer may just have made one.
      if (ETag !== this.etag) this.writtenAt = Date.now();
      this.etag = ETag;
      return value;
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === "NoSuchKey" && !this.etag)
        return { epoch: this.epoch, versions: {} };
      throw error;
    }
  }

  private async put(key: string, value: unknown, etag?: string) {
    const Body = Buffer.isBuffer(value) ? value : JSON.stringify(value);
    if (Buffer.byteLength(Body) > maxBytes) throw new Error("S3 checkpoint exceeds 64 MiB");
    await this.lease.beforeStep(this.epoch);
    const confirm = () => {
      if (!this.lease.remainingMs(this.epoch)) throw new Error("Unconfirmed S3 commit");
    };
    const ETag = await putS3Object(this.root, key, Body, { match: etag, check: confirm });
    confirm();
    if (!ETag) throw new Error("Unconfirmed S3 commit");
    return ETag;
  }

  private async save(state: Checkpoint) {
    const wait = this.writtenAt + 1_001 - Date.now();
    if (wait > 0) await sleep(wait);
    this.etag = await this.put(head, state, this.etag);
    this.writtenAt = Date.now();
  }

  private async inspect<T>(name: string, read: (table: Table) => Promise<T>): Promise<T> {
    const opening = this.db.openTable(name);
    let table: Table;
    try {
      table = await capped(this.lease.stepMs, () => opening);
    } catch (error) {
      void opening.then(
        (t) => t.close(),
        () => {},
      );
      throw error;
    }
    try {
      return await read(table);
    } finally {
      table.close();
    }
  }

  private async current(name: string) {
    if (!(await capped(this.lease.stepMs, () => this.db.tableNames())).includes(name)) return 0;
    try {
      return await this.inspect(name, (t) => capped(this.lease.stepMs, () => t.version()));
    } catch (error) {
      if (await halfMade(error, name, this.root)) return 0;
      throw error;
    }
  }

  /** Runs one step in the lease's time, which the caller has seen to: renewing it stops a step. */
  private async mutate<T>(run: (guard: () => number) => Promise<T>) {
    const epoch = this.epoch;
    const deadline = Date.now() + this.lease.stepMs;
    let active = true;
    const guard = () => {
      const remaining = deadline - Date.now();
      if (!active || remaining <= 0 || !this.lease.remainingMs(epoch)) throw deadlineExceeded();
      return remaining;
    };
    if (this.lease.remainingMs(epoch) <= this.lease.stepMs)
      throw new Error("Insufficient lease time for Lance commit");
    try {
      return await capped(this.lease.stepMs, () => run(guard));
    } finally {
      active = false;
    }
  }

  /**
   * Changes how a table is stored and no data: merges small files, extends indexes, and rewrites or
   * deletes the files of removed documents. It has no intent, and what goes wrong in it does not
   * fail the write before it, a lost lease included. The next write restores a table left part way,
   * and a later one tries again.
   */
  private async upkeep(state: Checkpoint, steps: CommitStep[]) {
    let changed = false;
    let failure: { cause: unknown } | undefined;
    for (const operation of steps) {
      const name = operation.table;
      const known = state.versions[name];
      if (!known?.version) continue;
      await this.lease.confirm(this.epoch);
      const deadline = Date.now() + this.lease.upkeepMs;
      let renewing: Promise<unknown> = Promise.resolve();
      const beat = setInterval(() => {
        renewing = renewing.then(() => this.lease.beforeStep(this.epoch)).catch(() => {});
      }, this.lease.stepMs / 4);
      const guard = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || !this.lease.remainingMs(this.epoch)) throw deadlineExceeded();
        return remaining;
      };
      let left: boolean | number = true;
      try {
        left = await capped(this.lease.upkeepMs, () => this.apply(operation, guard));
      } catch (cause) {
        failure = { cause };
        break;
      } finally {
        clearInterval(beat);
        await renewing;
      }
      const after = typeof left === "number" ? left : await this.current(name);
      if (after === known.version) continue;
      state.versions[name] = { version: after, epoch: this.epoch, batchId: randomUUID() };
      changed = true;
    }
    if (changed) await this.save(state);
    if (failure) throw failure.cause;
  }

  private async verifyCreation(name: string, payload: CommitStep["payload"]) {
    if (name === FORMAT_TABLE) {
      const record = await capped(this.lease.stepMs, () => checkFormat(this.db, false));
      verifyFormatCreation(record, payload);
      return;
    }
    const rows = await this.inspect(name, async (t) => {
      await capped(this.lease.stepMs, () => t.checkout(1));
      return capped(this.lease.stepMs, () => t.countRows());
    });
    if (rows) throw new Error("Nonempty Lance creation");
  }

  private async reconcile(state: Checkpoint) {
    const names = Object.entries(state.versions);
    const versions = await Promise.all(
      names.map(([name, { version }]) =>
        // A table that has a version is there, so it is opened without looking for it first.
        version
          ? this.inspect(name, (t) => capped(this.lease.stepMs, () => t.version())).catch(() =>
              this.current(name),
            )
          : this.current(name),
      ),
    );
    for (const [i, [name, known]] of names.entries()) {
      const actual = versions[i]!;
      if (actual === known.version) continue;
      if (actual < known.version) throw new Error("Missing committed Lance version");
      // A crash can leave a table the intent created. Its first version is the empty one.
      const pending = state.pending;
      const creation = pending?.steps.find(
        (s, i) => i >= pending.next && s.table === name && s.kind === "create",
      );
      if (!known.version) {
        if (!creation) throw new Error("Unexpected Lance table");
        await this.verifyCreation(name, creation.payload);
        if (actual === 1) {
          state.versions[name] = { version: 1, epoch: this.epoch, batchId: pending!.batchId };
          await this.save(state);
          continue;
        }
      }
      await this.inspect(name, async (table) => {
        await capped(this.lease.stepMs, () => table.checkout(known.version || 1));
        await this.lease.beforeStep(this.epoch);
        await this.mutate((guard) => {
          guard();
          return table.restore();
        });
      });
      this.restored?.(name);
      const restored = await this.current(name);
      if (restored !== actual + 1) throw new Error("Unexpected Lance restore version");
      state.versions[name] = { version: restored, epoch: this.epoch, batchId: randomUUID() };
      await this.save(state);
    }
  }

  private async prepare(versions: Checkpoint["versions"], pending: z.infer<typeof batch>) {
    if (checkCapacity(versions, pending)) return;
    const paths = new Set<string>();
    for (const { kind, payload } of pending.steps) {
      if (kind !== "merge" || !Array.isArray(payload)) continue;
      for (const record of payload) {
        if (
          record &&
          typeof record === "object" &&
          "path" in record &&
          typeof record.path === "string"
        )
          paths.add(record.path);
      }
    }
    if (paths.size !== 1) throw new CheckpointTooLarge("S3 checkpoint exceeds 64 MiB");
    for (const [i, operation] of pending.steps.entries()) {
      if (
        operation.kind !== "merge" ||
        !Array.isArray(operation.payload) ||
        !operation.payload.length
      )
        continue;
      const chunks = [];
      for (const bytes of encode(operation.payload)) {
        if (chunks.length >= maxChunks) throw new Error("S3 merge payload exceeds 1 GiB");
        await this.put(payloadKey(pending.batchId, i, chunks.length), bytes);
        chunks.push({
          bytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        });
      }
      pending.steps[i] = { ...operation, payload: null, chunks };
      if (checkCapacity(versions, pending)) return;
    }
    throw new CheckpointTooLarge("S3 checkpoint exceeds 64 MiB");
  }

  private async materialize(pending: z.infer<typeof batch>, at: number): Promise<CommitStep> {
    const { chunks, ...operation } = pending.steps[at]!;
    if (!chunks) return operation;
    const records = [];
    let parts: Buffer[] = [];
    for (const [i, chunk] of chunks.entries()) {
      await this.lease.beforeStep(this.epoch);
      const { bytes } = await this.get(payloadKey(pending.batchId, at, i), chunk.bytes);
      if (
        bytes.length !== chunk.bytes ||
        createHash("sha256").update(bytes).digest("hex") !== chunk.sha256
      )
        throw new Error("Invalid S3 merge payload");
      let start = 0;
      for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
        parts.push(bytes.subarray(start, end));
        records.push(JSON.parse(Buffer.concat(parts).toString()));
        parts = [];
        start = end + 1;
      }
      if (start < bytes.length) parts.push(bytes.subarray(start));
    }
    if (parts.length || !records.length) throw new Error("Incomplete S3 merge payload");
    return step.parse({ ...operation, payload: records });
  }

  /**
   * The steps that are left, in rounds. A round has one step at most for each table, and its tables
   * are written side by side: a kill can leave any of them written, and recovery puts every table
   * back to its recorded version before it replays all steps. Only `apart` tables share a round, and
   * no step moves past one of another table, whose readers count on the order. A large payload is
   * read back for its step alone.
   */
  private rounds(pending: z.infer<typeof batch>): number[][] {
    const rounds: number[][] = [];
    let from = 0;
    const placed = new Map<string, number>();
    for (let i = pending.next; i < pending.steps.length; i++) {
      const { table, chunks } = pending.steps[i]!;
      if (chunks || !this.apart?.(table)) {
        rounds.push([i]);
        from = rounds.length;
        placed.clear();
        continue;
      }
      const at = placed.get(table) ?? from;
      (rounds[at] ??= []).push(i);
      placed.set(table, at + 1);
    }
    return rounds;
  }

  private async replay(state: Checkpoint) {
    const pending = state.pending;
    if (!pending) return;
    for (const round of this.rounds(pending)) {
      const operations = await Promise.all(round.map((i) => this.materialize(pending, i)));
      await this.lease.beforeStep(this.epoch);
      const done = await Promise.allSettled(
        operations.map(async (operation) => {
          const name = operation.table;
          const before = state.versions[name]!.version;
          const committed = await this.mutate((guard) =>
            this.apply(operation, guard, pending.layout),
          );
          const after = typeof committed === "number" ? committed : await this.current(name);
          if (
            after !== before + Number(committed !== false) ||
            (!after && operation.kind === "create")
          )
            throw new Error("Unexpected Lance commit version");
          return { name, before, after };
        }),
      );
      // A writer that lost the lease leaves the rest to the one that took it.
      await this.lease.confirm(this.epoch);
      for (const step of done) {
        if (step.status === "rejected") throw step.reason;
        const { name, before, after } = step.value;
        if (after !== before)
          state.versions[name] = { version: after, epoch: this.epoch, batchId: pending.batchId };
      }
    }
    delete state.pending;
    await this.save(state);
  }

  async stagingRead<T>(read: () => Promise<T>) {
    await this.lease.beforeStep(this.epoch);
    return capped(this.lease.stepMs, read);
  }

  recover() {
    return this.commit([]);
  }

  /** Under the lease: drops the journal's own objects from before `cutoff` that nothing reads. */
  async sweep(cutoff: number) {
    await this.lease.beforeStep(this.epoch);
    const { pending } = await this.load();
    const needed = pending && `_groveindex/payloads/${pending.batchId}/`;
    for await (const { key, at } of listS3Objects(this.root, "_groveindex/payloads/")) {
      if (at >= cutoff || (needed && key.startsWith(needed))) continue;
      await this.lease.beforeStep(this.epoch);
      await dropS3Object(this.root, key);
    }
  }

  /** The fragments of a table with rows marked as deleted, in any version still kept. */
  async marked(name: string) {
    const files: string[] = [];
    for await (const { key } of listS3Objects(this.root, `${name}.lance/_deletions/`))
      files.push(key.slice(key.lastIndexOf("/") + 1));
    return files;
  }

  /**
   * Loads the record, and first finishes what an interrupted writer left. `again` is for a call that
   * follows another under the same lease: nobody else can have written since, so what that one left
   * holds as long as the lease does.
   */
  private async ready(again = false): Promise<Checkpoint> {
    await this.lease.beforeStep(this.epoch);
    const { settled } = this;
    this.settled = undefined;
    if (again && settled?.epoch === this.epoch) {
      await this.lease.confirm(this.epoch);
      return settled;
    }
    const reads = [
      this.lease.confirm(this.epoch),
      this.readFormat && capped(this.lease.stepMs, this.readFormat),
      this.load(),
    ] as const;
    await Promise.allSettled(reads);
    await reads[0];
    // Recovery can itself restore or replay tables. Refuse incompatible roots first.
    await reads[1];
    const state = await reads[2];
    if (state.epoch !== this.epoch) {
      state.epoch = this.epoch;
      await this.save(state);
    }
    await this.reconcile(state);
    await this.replay(state);
    return state;
  }

  /** Under the lease: runs upkeep the caller waits for. Unlike after a write, a failure is its own. */
  async finish(steps: CommitStep[]) {
    if (this.active) throw new Error("Concurrent journal access");
    this.active = true;
    try {
      const state = await this.ready(true);
      await this.upkeep(state, z.array(step).parse(steps));
      this.settled = state;
    } catch (error) {
      this.destroy();
      throw error;
    } finally {
      this.active = false;
    }
  }

  async commit(steps: CommitStep[], mode: "acquire" | "held" = "acquire", origin?: CommitLayout) {
    if (this.active) throw new Error("Concurrent journal access");
    this.active = true;
    let own: z.infer<typeof batch> | undefined;
    try {
      const [work = [], upkeep = []] = [false, true].map((later) =>
        z.array(step).parse(steps.filter(({ kind }) => (kind === "upkeep") === later)),
      );
      if (mode === "acquire") this.epoch = await this.lease.acquire();
      const state = await this.ready(mode === "held");
      // Upkeep that fails can leave a table ahead of the record, so the next call looks again.
      const settle = () =>
        this.upkeep(state, upkeep).then(
          () => {
            this.settled = state;
          },
          () => {},
        );
      if (!work.length) return await settle();
      if (this.readFormat) {
        const format = formatStep(await this.stagingRead(this.readFormat));
        if (format) work.unshift(format);
      }
      const batchId = randomUUID();
      const tables = [...new Set(work.map((s) => s.table))];
      for (const name of tables) {
        if (!Object.hasOwn(state.versions, name)) {
          state.versions[name] = { version: await this.current(name), epoch: 0, batchId };
        }
      }
      state.pending = {
        batchId,
        epoch: this.epoch,
        tables,
        steps: work,
        next: 0,
        layout: origin && layout.parse(origin),
      };
      await this.prepare(state.versions, state.pending);
      await this.save(state);
      own = state.pending;
      await this.replay(state);
      own = undefined;
      await settle();
    } catch (error) {
      if (!(error instanceof CheckpointTooLarge)) this.destroy();
      if (own && error instanceof GroveIndexError && error.code === "store_locked")
        throw savedInPart("The next write finishes it.", error);
      throw error;
    } finally {
      this.active = false;
    }
  }
}
