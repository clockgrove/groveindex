import { createHash, randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { Connection, Table } from "@lancedb/lancedb";
import { z } from "zod";
import {
  checkFormat,
  FORMAT_TABLE,
  formatStep,
  type IndexFormat,
  verifyFormatCreation,
} from "./index-format.ts";
import { type S3Lease, s3Root } from "./lease.ts";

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
  kind: z.enum(["create", "update", "merge", "delete", "index", "optimize"]),
  payload: z.preprocess((value) => {
    validateKeys(value);
    return value;
  }, z.json()),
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
    attemptEpoch: z.int().positive().optional(),
    next: z.int().nonnegative(),
  })
  .refine(
    ({ tables, steps, next }) =>
      next < steps.length &&
      JSON.stringify(tables) === JSON.stringify([...new Set(steps.map((s) => s.table))]),
  );
const version = z.strictObject({
  version: z.int().nonnegative(),
  epoch: z.int().nonnegative(),
  batchId: z.uuid(),
  metadata: z.string().optional(),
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
        (pending.epoch <= epoch &&
          (pending.attemptEpoch === undefined ||
            (pending.attemptEpoch >= pending.epoch && pending.attemptEpoch <= epoch)) &&
          pending.tables.every((name) => Object.hasOwn(versions, name)))),
  );
type Checkpoint = z.infer<typeof checkpoint>;

function metadataPath(name: string, version: number, id: string) {
  return `_groveindex/commits/${name}/${version}/${id}.json`;
}

/** No intent was published. The holder can stage smaller groups safely. */
export class CheckpointTooLarge extends Error {}

// A valid intent must fit even after every tracked table has been restored
// and the pending step counter and lease epoch have grown.
function checkCapacity(versions: Checkpoint["versions"], pending: z.infer<typeof batch>) {
  const max = Number.MAX_SAFE_INTEGER;
  const largest = {
    epoch: max,
    pending: { ...pending, next: max, attemptEpoch: max },
    versions: Object.fromEntries(
      Object.keys(versions).map((name) => [
        name,
        {
          epoch: max,
          version: max,
          batchId: pending.batchId,
          metadata: metadataPath(name, max, pending.batchId),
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

async function capped<T>(ms: number, operation: () => Promise<T>): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Lance commit deadline exceeded")), ms);
  try {
    return await Promise.race([operation(), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

type Apply = (step: CommitStep, guard: () => number, layout?: CommitLayout) => Promise<boolean>;

/**
 * One instance per serialized writer. The adopter validates payloads against its
 * schema and applies exactly one idempotent mutation per step. Only the format record is created populated.
 * Call guard immediately before native dispatch, after any awaits. Return true
 * for a committed version and false for a no-op.
 * Abandon the instance on failure: an uncancellable native commit may still land.
 */
export class CommitJournal {
  private readonly root: ReturnType<typeof s3Root>;
  private readonly lease: S3Lease;
  private readonly db: Connection;
  private readonly apply: Apply;
  private readonly readFormat?: () => Promise<IndexFormat | undefined>;
  private etag?: string;
  private writtenAt = 0;
  private active = false;
  private epoch = 0;
  private mutated = false;

  constructor(
    uri: string,
    options: Record<string, string>,
    lease: S3Lease,
    db: Connection,
    apply: Apply,
    readFormat?: () => Promise<IndexFormat | undefined>,
  ) {
    this.root = s3Root(uri, options);
    this.lease = lease;
    this.db = db;
    this.apply = apply;
    this.readFormat = readFormat;
  }

  destroy() {
    this.root.client.destroy();
    this.lease.destroy();
  }

  private async get(key: string, limit: number) {
    const { client, target } = this.root;
    const abortSignal = AbortSignal.timeout(5_000);
    const { Body, ETag, ContentLength } = await client.send(new GetObjectCommand(target(key)), {
      abortSignal,
    });
    if (!Body || !("destroy" in Body)) throw new Error("Missing S3 checkpoint body");
    if (!ETag || !ContentLength || ContentLength > limit || abortSignal.aborted) {
      Body.destroy();
      throw new Error("Invalid S3 checkpoint");
    }
    const abort = () => Body.destroy(abortSignal.reason);
    abortSignal.addEventListener("abort", abort, { once: true });
    try {
      const bytes = Buffer.from(await Body.transformToByteArray());
      abortSignal.throwIfAborted();
      if (bytes.length !== ContentLength) throw new Error("Incomplete S3 object");
      return { bytes, ETag };
    } finally {
      abortSignal.removeEventListener("abort", abort);
    }
  }

  private async load(): Promise<Checkpoint> {
    try {
      const { bytes, ETag } = await this.get(head, maxBytes);
      const value = checkpoint.parse(JSON.parse(bytes.toString()));
      if (value.epoch > this.epoch) throw new Error("Stale lease epoch");
      this.etag = ETag;
      this.writtenAt = Date.now();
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
    const { client, target } = this.root;
    const { ETag } = await client.send(
      new PutObjectCommand({
        ...target(key),
        Body,
        ...(etag ? { IfMatch: etag } : { IfNoneMatch: "*" }),
      }),
      { abortSignal: AbortSignal.timeout(5_000) },
    );
    if (!ETag || !this.lease.remainingMs(this.epoch)) throw new Error("Unconfirmed S3 commit");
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
    return this.inspect(name, (t) => capped(this.lease.stepMs, () => t.version()));
  }

  private async mutate<T>(run: (guard: () => number) => Promise<T>, arm?: () => Promise<void>) {
    if (this.mutated) await this.lease.renew(this.epoch);
    await this.lease.beforeStep(this.epoch);
    await arm?.();
    const epoch = this.epoch;
    const deadline = Date.now() + this.lease.stepMs;
    let active = true;
    const guard = () => {
      const remaining = deadline - Date.now();
      if (!active || remaining <= 0 || !this.lease.remainingMs(epoch))
        throw new Error("Lance commit deadline exceeded");
      return remaining;
    };
    if (this.lease.remainingMs(epoch) <= this.lease.stepMs)
      throw new Error("Insufficient lease time for Lance commit");
    this.mutated = true;
    try {
      return await capped(this.lease.stepMs, () => run(guard));
    } finally {
      active = false;
    }
  }

  private async record(
    state: Checkpoint,
    name: string,
    batchId: string,
    actual: number,
    epoch = this.epoch,
  ) {
    const metadata = metadataPath(name, actual, randomUUID());
    const entry = { version: actual, epoch, batchId, metadata };
    // Only the CAS checkpoint selects a record. An abandoned PUT is never authoritative.
    await this.put(metadata, { table: name, ...entry });
    state.versions[name] = entry;
    await this.save(state);
  }

  private async verifyCreation(name: string, payload: CommitStep["payload"]) {
    if (name === FORMAT_TABLE) {
      const record = await capped(this.lease.stepMs, () => checkFormat(this.db, false));
      verifyFormatCreation(record, payload);
    } else if (
      (await this.inspect(name, (t) => capped(this.lease.stepMs, () => t.countRows()))) !== 0
    )
      throw new Error("Nonempty Lance creation");
  }

  private async reconcile(state: Checkpoint) {
    for (const [name, known] of Object.entries(state.versions)) {
      const actual = await this.current(name);
      if (actual === known.version) continue;
      if (actual < known.version) throw new Error("Missing committed Lance version");
      if (!known.version) {
        // A crash after creation, before checkpointing version one.
        const pending = state.pending;
        const operation = pending?.steps[pending.next];
        if (
          actual === 1 &&
          pending?.attemptEpoch &&
          operation?.table === name &&
          operation.kind === "create"
        ) {
          await this.verifyCreation(name, operation.payload);
          continue;
        }
        throw new Error("Unexpected Lance table");
      }
      await this.inspect(name, async (table) => {
        await capped(this.lease.stepMs, () => table.checkout(known.version));
        await this.mutate((guard) => {
          guard();
          return table.restore();
        });
      });
      const restored = await this.current(name);
      if (restored !== actual + 1) throw new Error("Unexpected Lance restore version");
      await this.record(state, name, randomUUID(), restored);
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

  private async materialize(pending: z.infer<typeof batch>): Promise<CommitStep> {
    const { chunks, ...operation } = pending.steps[pending.next]!;
    if (!chunks) return operation;
    const records = [];
    let parts: Buffer[] = [];
    for (const [i, chunk] of chunks.entries()) {
      await this.lease.beforeStep(this.epoch);
      const { bytes } = await this.get(payloadKey(pending.batchId, pending.next, i), chunk.bytes);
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

  private async replay(state: Checkpoint) {
    const pending = state.pending;
    if (!pending) return;
    while (pending.next < pending.steps.length) {
      const operation = await this.materialize(pending);
      const name = operation.table;
      const before = state.versions[name]!.version;
      const current = await this.current(name);
      let committed: boolean;
      let epoch = this.epoch;
      if (operation.kind === "create" && !before && current === 1 && pending.attemptEpoch) {
        epoch = pending.attemptEpoch;
        committed = true;
        await this.verifyCreation(name, operation.payload);
      } else {
        if (current !== before) throw new Error("Lance version changed before commit");
        committed = await this.mutate(
          (guard) => this.apply(operation, guard, pending.layout),
          async () => {
            // The first renewal must succeed before recovery is allowed to replay.
            // Creation can be adopted, so persist its writer on every retry.
            if (!pending.next || (operation.kind === "create" && !before)) {
              pending.attemptEpoch = this.epoch;
              await this.save(state);
            }
          },
        );
      }
      const after = await this.current(name);
      if (after !== before + Number(committed) || (!after && operation.kind === "create"))
        throw new Error("Unexpected Lance commit version");
      delete pending.attemptEpoch;
      pending.next++;
      if (pending.next === pending.steps.length) delete state.pending;
      if (after === before) await this.save(state);
      else await this.record(state, name, pending.batchId, after, epoch);
    }
  }

  async stagingRead<T>(read: () => Promise<T>) {
    await this.lease.beforeStep(this.epoch);
    return capped(this.lease.stepMs, read);
  }

  recover() {
    return this.commit([]);
  }

  async commit(steps: CommitStep[], mode: "acquire" | "held" = "acquire", origin?: CommitLayout) {
    if (this.active) throw new Error("Concurrent journal access");
    this.active = true;
    try {
      const work = z.array(step).parse(steps);
      if (mode === "held") await this.lease.beforeStep(this.epoch);
      else this.epoch = await this.lease.acquire();
      // Recovery can itself restore or replay tables. Refuse incompatible roots first.
      if (this.readFormat) await this.stagingRead(this.readFormat);
      const state = await this.load();
      const unstarted = state.pending?.next === 0 && !state.pending.attemptEpoch;
      if (unstarted) delete state.pending;
      if (state.epoch !== this.epoch || unstarted) {
        state.epoch = this.epoch;
        await this.save(state);
      }
      await this.reconcile(state);
      await this.replay(state);
      if (!work.length) return;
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
      await this.replay(state);
    } catch (error) {
      if (!(error instanceof CheckpointTooLarge)) this.destroy();
      throw error;
    } finally {
      this.active = false;
    }
  }
}
