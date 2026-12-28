/** What one operation of a server used: a request, or one step of an ingest job. */
import { AsyncLocalStorage } from "node:async_hooks";
import { outside } from "./deadline.ts";
import type { EmbedderInput } from "./embedder.ts";

/** The usage units an operation is measured in. */
export type Unit =
  "queries" | "documents" | "texts" | "images" | "audioS" | "videoS" | "transcribedS" | "pages";
export type Usage = Partial<Record<Unit, number>> & { price?: { usd: number } | "unknown" };

export type Stage =
  | ("embed" | "words" | "vectors" | "rows" | "rerank" | "freshness")
  // Of a save in a folder: its documents converted, and made with the models; what the index holds
  // of them, the room on the disk, the turn
  // among the callers' saves, the step lock, the ledger's transactions, the two tables' writes,
  // the copy in a bucket, and how long an upkeep of the folder ran beside it. Of a job's step also:
  // its documents taken from the queue, and all of its commit.
  | (
      | "convert"
      | "make"
      | "read"
      | "patch"
      | "room"
      | "turn"
      | "lock"
      | "ledger"
      | "documents"
      | "cache"
      | "copy"
      | "upkeep"
      | "queue"
      | "commit"
    );

/** What a folder does beside its jobs and saves, in no operation of theirs. */
export type Beside = "upkeep" | "copy";
/**
 * Told when such work begins. What it answers is called once that is over, with the seconds it
 * worked, or with none when there was nothing to do.
 */
export type OnBeside = (stage: Beside) => (seconds?: number) => void;

/**
 * What an upkeep does to a table: writes its indexes, merges its files, writes it again without
 * what was removed, or deletes its old versions.
 */
export type WorkKind = "indexes" | "merge" | "erasure" | "versions";
export interface UpkeepWork {
  kind: WorkKind;
  column?: string;
  /** Start of this piece of work, in Unix milliseconds. */
  startedAt?: number;
  table: string;
  ms: number;
  /** The rows outside the table's index before it. Absent when the table could not say. */
  behind?: number;
  /** It broke off, or lost its commit to a save. Part of it may be done. */
  failed?: true;
  /** The failed upkeep operation. Counting diagnostics omit the message. */
  message?: string;
  failure?: Failure;
}
/** What a file of a folder's copy is. `queue` is the media of waiting jobs. */
export type CopiedKind = "data" | "index" | "manifest" | "ledger" | "queue";
/** What one publish sent to the bucket, over all of its tries. */
export interface Published {
  ms: number;
  tries: number;
  files: number;
  bytes: number;
  largest?: { kind: CopiedKind; bytes: number };
  /** It was given up. */
  failed?: true;
}
/** Told what each upkeep that changed something did, once it is over, and how long it took. */
export type OnUpkeep = (ms: number, work: UpkeepWork[]) => void;
export type OnPublished = (sent: Published) => void;

const rounded = (n: number) => Math.round(n * 1e6) / 1e6;

/** An unexpected error as a log may hold it: its message can quote a document or its id. */
export interface Failure {
  error: string;
  kind?: string;
  at: string[];
  cause?: Failure;
}

export function failureOf(error: unknown, depth = 3): Failure {
  if (!(error instanceof Error)) return { error: typeof error, at: [] };
  const code = "code" in error && typeof error.code === "string" ? error.code : undefined;
  const kind = /\bLanceError\((\w+)\)/.exec(error.message)?.[1] ?? code;
  return {
    error: error.name,
    ...(kind && { kind }),
    // The stack begins with the message, which can hold lines of its own.
    at: (error.stack ?? "")
      .slice((error.stack ?? "").indexOf(error.message) + error.message.length)
      .split("\n")
      .filter((line) => /^ {4}at .*:\d+:\d+\)?$/.test(line))
      .slice(0, 6)
      .map((line) => line.trim().slice(3)),
    ...(error.cause !== undefined && depth > 0 && { cause: failureOf(error.cause, depth - 1) }),
  };
}

export class Operation {
  /** Server-selected operation name, safe to report to a waiting writer. */
  work?: string;
  lockHolder?: { name: string; work: string; heldMs?: number };
  readonly startedAt = performance.now();
  hits?: number;
  /** The collections of a find that names several. */
  collections?: string[];
  outcome = "ok";
  /** The index folder that the outcome is about. */
  folder?: string;
  /** What broke, when it was not an error GroveIndex answers with. */
  failure?: Failure;
  readonly embedding: { input: string; seconds: number }[] = [];
  /** Where a find or a save spent its time. Stages overlap where the work does. */
  readonly stages: { stage: Stage; seconds: number }[] = [];
  /** The time each space took to embed a search's words or an example. They run side by side. */
  readonly spaces: { space: string; seconds: number }[] = [];
  computeMs = 0;
  /** Requests to an embedding service sent again. */
  retries = 0;
  pauses = 0;
  /** Seconds each committed document waited for the writer. */
  readonly commitLag: number[] = [];
  private readonly units: Partial<Record<Unit, number>> = {};
  private hosted = 0;
  private priced = 0;
  private usd = 0;

  add(unit: Unit, n: number) {
    if (n > 0) this.units[unit] = (this.units[unit] ?? 0) + n;
  }

  addHosted(usd?: number) {
    if (usd === undefined) this.hosted++;
    else {
      this.priced++;
      this.usd += usd;
    }
  }

  get ms() {
    return performance.now() - this.startedAt;
  }

  /** Units it did not use are left out. */
  get usage(): Usage {
    return {
      ...(Object.fromEntries(
        Object.entries(this.units).map(([unit, n]) => [unit, rounded(n)]),
      ) as Usage),
      ...(this.hosted && {
        price: this.priced < this.hosted ? ("unknown" as const) : { usd: this.usd },
      }),
    };
  }
}

const operations = new AsyncLocalStorage<Operation | undefined>();
export const operation = () => operations.getStore();

/** Keeps work that a shared queue runs later in the operation that asked for it. */
export function carried<T>(work: () => T): () => T {
  const current = operation();
  return () => operations.run(current, work);
}

export async function operate<T>(op: Operation, work: () => Promise<T>): Promise<T> {
  return operations.run(op, work);
}

/** The `Server-Timing` header of an operation: its stages, its embedder calls and all of it, in milliseconds. */
export function serverTiming(op: Operation, ms: number): string {
  const times = new Map<string, number>();
  const add = (name: string, seconds: number) =>
    times.set(name, (times.get(name) ?? 0) + seconds * 1000);
  for (const { stage, seconds } of op.stages) add(stage, seconds);
  // A find's embedder calls are its embed stage.
  if (!times.has("embed")) for (const { seconds } of op.embedding) add("embed", seconds);
  times.set("total", ms);
  return [...times].map(([name, dur]) => `${name};dur=${dur.toFixed(1)}`).join(", ");
}

/** Notes that the running operation spent the time since `began` in a stage. */
export function spent(stage: Stage, began: number): void {
  operation()?.stages.push({ stage, seconds: (performance.now() - began) / 1000 });
}

/** Runs one stage of a find or a save, recording its time. */
export async function staged<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
  const began = performance.now();
  try {
    return await run();
  } finally {
    spent(stage, began);
  }
}

/** Embeds a search's words or an example in one space, recording the time that space took. */
export async function inSpace<T>(space: string, run: () => Promise<T>): Promise<T> {
  const began = performance.now();
  try {
    return await run();
  } finally {
    operation()?.spaces.push({ space, seconds: (performance.now() - began) / 1000 });
  }
}

const embedUnit = {
  image: "images",
  text: "texts",
  audio: "audioS",
  video: "videoS",
} as const;

/** Runs an embedder call, recording its time and what it embedded. */
export async function embedding<T>(
  input: EmbedderInput,
  items: readonly { seconds?: number }[],
  run: () => Promise<T>,
): Promise<T> {
  const op = operation();
  if (!op) return outside(run);
  const began = performance.now();
  try {
    const made = await outside(run);
    op.add(
      embedUnit[input],
      input === "image" || input === "text"
        ? items.length
        : items.reduce((sum, { seconds = 0 }) => sum + seconds, 0),
    );
    return made;
  } finally {
    op.embedding.push({ input, seconds: (performance.now() - began) / 1000 });
  }
}
