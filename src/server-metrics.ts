/** What a server reports about itself: its metrics and the log lines behind them. */
import { readFile } from "node:fs/promises";
import { cacheUse } from "./lance-store.ts";
import { Counter, type Family, Histogram, openMetrics } from "./metrics.ts";
import { controlRequests, type Operation, tableMetric, tableRequests } from "./telemetry.ts";
import type { Tenant } from "./tenant.ts";

const seconds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
const STATES = [
  "queued",
  "converting",
  "embedded",
  "committed",
  "failed",
  "superseded",
  "cancelled",
];

export class ServerMetrics {
  private readonly requests = new Counter();
  private readonly latency = new Histogram(seconds);
  private readonly embed = new Histogram(seconds);
  private readonly retries = new Counter();
  private readonly stages = new Histogram(seconds);
  private readonly findRequests = new Histogram([0, 1, 2, 5, 10, 20, 50, 100, 200, 500]);
  private readonly steps = new Counter();
  private readonly commitLag = new Histogram([...seconds, 300, 1800]);
  private readonly takeovers = new Counter();
  private readonly pauses = new Counter();

  constructor() {
    this.retries.add({}, 0);
    this.takeovers.add({}, 0);
    this.pauses.add({}, 0);
  }

  private embedded(op: Operation) {
    for (const { input, seconds } of op.embedding) this.embed.observe({ input }, seconds);
    this.retries.add({}, op.retries);
  }

  request(operation: string, op: Operation) {
    this.requests.add({ operation, outcome: op.outcome });
    this.latency.observe({ operation }, op.ms / 1000);
    this.embedded(op);
    if (operation === "find" && op.outcome === "ok")
      for (const { stage, seconds } of op.stages) this.stages.observe({ stage }, seconds);
    if (operation !== "find" || !op.alone || op.outcome !== "ok") return;
    // A find answered without a request of some kind counts as zero, or the average would be high.
    for (const kind of new Set([...Object.keys(tableRequests()), ...Object.keys(op.store)]))
      this.findRequests.observe({ kind }, op.store[kind] ?? 0);
  }

  step(op: Operation) {
    this.steps.add({ outcome: op.outcome });
    this.embedded(op);
    for (const lag of op.commitLag) this.commitLag.observe({}, lag);
    this.takeovers.add({}, op.takeovers);
    this.pauses.add({}, op.pauses);
  }

  async text(tenant: Tenant): Promise<string> {
    const { used, ...limits } = cacheUse();
    const labelled = (values: object, label: string): Family["samples"] =>
      Object.entries(values).map(([key, value]) => ["", { [label]: key }, value]);
    const families: Family[] = [
      {
        name: "process_resident_memory_bytes",
        type: "gauge",
        help: "Memory the server's process holds.",
        samples: [["", {}, process.memoryUsage.rss()]],
      },
      {
        name: "process_cpu_seconds",
        type: "counter",
        help: "Processor time the server's process has used.",
        samples: [
          ["_total", {}, (({ user, system }) => (user + system) / 1e6)(process.cpuUsage())],
        ],
      },
      {
        name: "groveindex_memory_bytes",
        type: "gauge",
        help: "What the process's memory is. Kinds can overlap.",
        samples: Object.entries(await memoryKinds()).map(([kind, bytes]) => ["", { kind }, bytes]),
      },
      {
        name: "groveindex_index_bytes",
        type: "gauge",
        help: "Files of the indexes searches rank with, when they were last loaded.",
        samples: labelled(tenant.indexBytes(), "index"),
      },
      {
        name: "groveindex_cache_limit_bytes",
        type: "gauge",
        help: "What each of LanceDB's caches may hold.",
        samples: labelled(limits, "cache"),
      },
      {
        name: "groveindex_cache_bytes",
        type: "gauge",
        help: "What LanceDB's caches hold together.",
        samples: [["", {}, used]],
      },
      {
        name: "groveindex_requests",
        type: "counter",
        help: "Requests answered, by operation and outcome.",
        samples: this.requests.samples(),
      },
      {
        name: "groveindex_request_duration_seconds",
        type: "histogram",
        help: "Time to answer a request, by operation.",
        samples: this.latency.samples(),
      },
      {
        name: "groveindex_embed_duration_seconds",
        type: "histogram",
        help: "Time of an embedder call, by input.",
        samples: this.embed.samples(),
      },
      {
        name: "groveindex_embed_retries",
        type: "counter",
        help: "Requests sent again after Cloudflare's embedding service refused or failed one.",
        samples: this.retries.samples(),
      },
      {
        name: "groveindex_find_stage_duration_seconds",
        type: "histogram",
        help: "Time of one stage of a find. Stages can overlap.",
        samples: this.stages.samples(),
      },
      {
        name: "groveindex_store_request_duration_seconds",
        type: "histogram",
        help: "Object-store round trip, by client and operation.",
        samples: [...tableDurations(), ...controlRequests.samples({ client: "control" })],
      },
      {
        name: "groveindex_find_store_requests",
        type: "histogram",
        help: "Object-store requests of a find that ran alone, by kind.",
        samples: this.findRequests.samples(),
      },
      {
        name: "groveindex_write_queue_depth",
        type: "gauge",
        help: "Writes waiting for the writer.",
        samples: [["", {}, tenant.waiting]],
      },
      {
        name: "groveindex_ingest_steps",
        type: "counter",
        help: "Ingest job steps, by outcome.",
        samples: this.steps.samples(),
      },
      {
        name: "groveindex_ingest_commit_lag_seconds",
        type: "histogram",
        help: "Time a processed document waited to be committed.",
        samples: this.commitLag.samples(),
      },
      {
        name: "groveindex_ingest_redelivered_claims",
        type: "counter",
        help: "Claims taken over from a worker that stopped.",
        samples: this.takeovers.samples(),
      },
      {
        name: "groveindex_ingest_backpressure_pauses",
        type: "counter",
        help: "Times a job paused because the store or an embedder could not take more work.",
        samples: this.pauses.samples(),
      },
    ];
    let up = 1;
    try {
      const { lease, backlog } = await tenant.state();
      if (lease) {
        const held = lease.expiresAt > Date.now();
        families.push(
          {
            name: "groveindex_lease_epoch",
            type: "gauge",
            help: "Epoch of the writer lease.",
            samples: [["", {}, lease.epoch]],
          },
          {
            name: "groveindex_lease_held",
            type: "gauge",
            help: "Whether this server holds the writer lease.",
            samples: [["", {}, held && lease.own ? 1 : 0]],
          },
          {
            name: "groveindex_lease_holder",
            type: "info",
            help: "The server that holds the writer lease.",
            samples: held ? [["_info", { holder: lease.holder }, 1]] : [],
          },
        );
      }
      if (backlog) {
        const { states, oldest, stagedBytes } = backlog;
        families.push(
          {
            name: "groveindex_ingest_items",
            type: "gauge",
            help: "Documents in the ingest ledger, by state.",
            samples: STATES.map((state) => ["", { state }, states[state] ?? 0]),
          },
          {
            name: "groveindex_ingest_oldest_item_age_seconds",
            type: "gauge",
            help: "Age of the oldest document not yet settled; 0 when there is none.",
            samples: [["", {}, oldest === undefined ? 0 : Math.max(0, Date.now() - oldest) / 1000]],
          },
          {
            name: "groveindex_ingest_staging_bytes",
            type: "gauge",
            help: "Size of the processed documents waiting to be committed.",
            samples: [["", {}, stagedBytes]],
          },
        );
      }
    } catch {
      up = 0;
    }
    families.push({
      name: "groveindex_store_up",
      type: "gauge",
      help: "Whether the store answered this scrape.",
      samples: [["", {}, up]],
    });
    return openMetrics(families);
  }
}

/** `native` is what the process allocated outside JavaScript, `files` the pages of files it mapped. */
async function memoryKinds(): Promise<Record<string, number>> {
  const { heapTotal, heapUsed, external, arrayBuffers } = process.memoryUsage();
  const kinds = { heap: heapTotal, heap_used: heapUsed, external, array_buffers: arrayBuffers };
  // Only Linux tells the two apart.
  const status = await readFile("/proc/self/status", "utf8").catch(() => "");
  const held = (name: string) =>
    Number(new RegExp(`^${name}:\\s+(\\d+) kB$`, "m").exec(status)?.[1]);
  const [anonymous, files] = [held("RssAnon") * 1024, held("RssFile") * 1024];
  if (Number.isNaN(anonymous) || Number.isNaN(files)) return kinds;
  return { ...kinds, native: Math.max(0, anonymous - heapTotal - external), files };
}

const tableDurations = () =>
  (["_bucket", "_count", "_sum"] as const).flatMap((suffix) =>
    tableMetric(`lance_object_store_request_duration_seconds${suffix}`).map(
      ({
        value,
        attributes: { operation = "other", le },
      }): [string, Record<string, string>, number] => [
        suffix,
        { operation, client: "tables", ...(le !== undefined && { le }) },
        value,
      ],
    ),
  );
