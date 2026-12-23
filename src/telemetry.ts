/** What one operation of a server used: a request, or one step of an ingest job. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { EmbedderInput } from "./embedder.ts";
import { Histogram } from "./metrics.ts";

/** The usage units an operation is measured in. */
export type Unit =
  "queries" | "documents" | "texts" | "images" | "audioS" | "videoS" | "transcribedS" | "pages";
export type Usage = Partial<Record<Unit, number>> & { price?: { usd: number } | "unknown" };

export type Stage = "embed" | "words" | "vectors" | "rows" | "rerank" | "freshness";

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
  readonly startedAt = performance.now();
  hits?: number;
  /** The collections of a find that names several. */
  collections?: string[];
  outcome = "ok";
  /** What broke, when it was not an error GroveIndex answers with. */
  failure?: Failure;
  /** Whether nothing else used a store in this process meanwhile, which store counts need. */
  alone = false;
  /** Object-store requests, by kind. */
  readonly store: Record<string, number> = {};
  readonly embedding: { input: string; seconds: number }[] = [];
  /** Where a find spent its time. Stages overlap where the work does. */
  readonly stages: { stage: Stage; seconds: number }[] = [];
  computeMs = 0;
  /** Requests to an embedding service sent again. */
  retries = 0;
  takeovers = 0;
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

// Lance reports its requests for the whole process, so work that overlaps cannot be told apart.
let running = 0;
let begun = 0;

export async function operate<T>(op: Operation, work: () => Promise<T>): Promise<T> {
  const first = running++ === 0;
  const turn = ++begun;
  const before = tableRequests();
  try {
    return await operations.run(op, work);
  } finally {
    running--;
    op.alone = first && begun === turn;
    for (const [kind, n] of Object.entries(tableRequests())) {
      const made = n - (before[kind] ?? 0);
      if (made > 0) op.store[kind] = (op.store[kind] ?? 0) + made;
    }
  }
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

/** Runs one stage of a find, recording its time. */
export async function staged<T>(stage: Stage, run: () => Promise<T>): Promise<T> {
  const op = operation();
  if (!op) return run();
  const began = performance.now();
  try {
    return await run();
  } finally {
    op.stages.push({ stage, seconds: (performance.now() - began) / 1000 });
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
  if (!op) return run();
  const began = performance.now();
  try {
    const made = await run();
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

const storeSeconds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];
/** Requests this process made for the lease, the commit record and the ingest queue. */
export const controlRequests = new Histogram(storeSeconds);

type Command = (args: never) => Promise<unknown>;
/** AWS SDK middleware that counts and times each request. */
export const counted =
  (next: Command, { commandName = "" }: { commandName?: string }) =>
  async (args: never) => {
    const kind = commandName.replace(/Object.*|Command$/g, "").toLowerCase();
    const began = performance.now();
    try {
      return await next(args);
    } finally {
      const op = operation();
      if (op) op.store[kind] = (op.store[kind] ?? 0) + 1;
      controlRequests.observe({ operation: kind }, (performance.now() - began) / 1000);
    }
  };

type Observe = (value: number, attributes: Record<string, string>) => void;
type Callback = (result: { observe: Observe }) => void;
type Meters = { getMeter(name: string): unknown };
const instruments = new Map<string, Callback>();

/** Starts Lance's own request counters, which cover the whole process. */
export function recordTableRequests(lancedb: {
  instrumentLanceDbMetrics?: (provider: never) => boolean;
}) {
  const instrument = (name: string) => ({
    addCallback: (callback: Callback) => void instruments.set(name, callback),
  });
  const meters: Meters = {
    getMeter: () => ({ createObservableCounter: instrument, createObservableGauge: instrument }),
  };
  lancedb.instrumentLanceDbMetrics?.(meters as never);
}

const local = new Set(["file", "memory", "file-object-store"]);

/** Lance's figures for remote stores. */
export function tableMetric(name: string) {
  const points: { value: number; attributes: Record<string, string> }[] = [];
  instruments.get(name)?.({
    observe: (value, attributes) => {
      if (!local.has(attributes.base ?? "")) points.push({ value, attributes });
    },
  });
  return points;
}

/** Every object-store request this process made for tables, by kind. */
export function tableRequests() {
  const counts: Record<string, number> = {};
  for (const { value, attributes } of tableMetric("lance_object_store_requests_total")) {
    const kind = attributes.operation ?? "other";
    counts[kind] = (counts[kind] ?? 0) + value;
  }
  return counts;
}
