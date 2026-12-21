import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { GetObjectCommand, PutObjectCommand, S3ServiceException } from "@aws-sdk/client-s3";
import type { Connection, Table } from "@lancedb/lancedb";
import { z } from "zod";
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
  kind: z.enum(["create", "merge", "delete", "index", "optimize"]),
  payload: z.preprocess((value) => {
    validateKeys(value);
    return value;
  }, z.json()),
});
export type CommitStep = z.infer<typeof step>;
const batch = z
  .strictObject({
    batchId: z.uuid(),
    epoch: z.int().positive(),
    tables: z.array(tableName),
    steps: z.array(step).nonempty(),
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
  if (Buffer.byteLength(JSON.stringify(largest)) > maxBytes)
    throw new CheckpointTooLarge("S3 checkpoint exceeds 64 MiB");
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

type Apply = (step: CommitStep, guard: () => number) => Promise<boolean>;

/**
 * One instance per serialized writer. The adopter validates payloads against its
 * schema and applies exactly one idempotent mutation per step. Creation is empty.
 * Call guard immediately before native dispatch, after any awaits. Return true
 * for a committed version and false for a no-op.
 * Abandon the instance on failure: an uncancellable native commit may still land.
 */
export class CommitJournal {
  private readonly root: ReturnType<typeof s3Root>;
  private readonly lease: S3Lease;
  private readonly db: Connection;
  private readonly apply: Apply;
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
  ) {
    this.root = s3Root(uri, options);
    this.lease = lease;
    this.db = db;
    this.apply = apply;
  }

  destroy() {
    this.root.client.destroy();
    this.lease.destroy();
  }

  private async load(): Promise<Checkpoint> {
    const { client, target } = this.root;
    const abortSignal = AbortSignal.timeout(5_000);
    try {
      const { Body, ETag, ContentLength } = await client.send(new GetObjectCommand(target(head)), {
        abortSignal,
      });
      if (!Body || !("destroy" in Body)) throw new Error("Missing S3 checkpoint body");
      if (!ETag || !ContentLength || ContentLength > maxBytes || abortSignal.aborted) {
        Body.destroy();
        throw new Error("Invalid S3 checkpoint");
      }
      const abort = () => Body.destroy(abortSignal.reason);
      abortSignal.addEventListener("abort", abort, { once: true });
      try {
        const value = checkpoint.parse(JSON.parse(await Body.transformToString()));
        abortSignal.throwIfAborted();
        if (value.epoch > this.epoch) throw new Error("Stale lease epoch");
        this.etag = ETag;
        this.writtenAt = Date.now();
        return value;
      } finally {
        abortSignal.removeEventListener("abort", abort);
      }
    } catch (error) {
      if (error instanceof S3ServiceException && error.name === "NoSuchKey" && !this.etag)
        return { epoch: this.epoch, versions: {} };
      throw error;
    }
  }

  private async put(key: string, value: unknown, etag?: string) {
    const Body = JSON.stringify(value);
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

  private async reconcile(state: Checkpoint) {
    for (const [name, known] of Object.entries(state.versions)) {
      const actual = await this.current(name);
      if (actual === known.version) continue;
      if (actual < known.version) throw new Error("Missing committed Lance version");
      if (!known.version) {
        // A crash after empty creation, before checkpointing version one.
        if (
          actual === 1 &&
          state.pending?.attemptEpoch &&
          state.pending.steps[state.pending.next]?.table === name &&
          state.pending.steps[state.pending.next]?.kind === "create" &&
          (await this.inspect(name, (t) => capped(this.lease.stepMs, () => t.countRows()))) === 0
        )
          continue;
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

  private async replay(state: Checkpoint) {
    const pending = state.pending;
    if (!pending) return;
    while (pending.next < pending.steps.length) {
      const operation = pending.steps[pending.next]!;
      const name = operation.table;
      const before = state.versions[name]!.version;
      const current = await this.current(name);
      let committed: boolean;
      let epoch = this.epoch;
      if (operation.kind === "create" && !before && current === 1 && pending.attemptEpoch) {
        epoch = pending.attemptEpoch;
        committed = true;
        if ((await this.inspect(name, (t) => capped(this.lease.stepMs, () => t.countRows()))) !== 0)
          throw new Error("Nonempty Lance creation");
      } else {
        if (current !== before) throw new Error("Lance version changed before commit");
        committed = await this.mutate(
          (guard) => this.apply(operation, guard),
          async () => {
            // The first renewal must succeed before recovery is allowed to replay.
            // Empty creation can be adopted, so persist its writer on every retry.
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

  async commit(steps: CommitStep[], mode: "acquire" | "held" = "acquire") {
    if (this.active) throw new Error("Concurrent journal access");
    this.active = true;
    try {
      const work = z.array(step).parse(steps);
      if (mode === "held") await this.lease.beforeStep(this.epoch);
      else this.epoch = await this.lease.acquire();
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
      const batchId = randomUUID();
      const tables = [...new Set(work.map((s) => s.table))];
      for (const name of tables) {
        if (!Object.hasOwn(state.versions, name)) {
          state.versions[name] = { version: await this.current(name), epoch: 0, batchId };
        }
      }
      state.pending = { batchId, epoch: this.epoch, tables, steps: work, next: 0 };
      checkCapacity(state.versions, state.pending);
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
