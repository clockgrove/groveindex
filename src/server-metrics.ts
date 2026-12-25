/** What a server reports about itself: its metrics and the log lines behind them. */
import { readFile } from "node:fs/promises";
import { cacheUse } from "./lance-store.ts";
import { copyRequests, Counter, type Family, Histogram, openMetrics } from "./metrics.ts";
import type { Beside, Operation, Stage } from "./telemetry.ts";
import type { Tenant } from "./tenant.ts";

const seconds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60];
export class ServerMetrics {
  private readonly requests = new Counter();
  private readonly latency = new Histogram(seconds);
  private readonly embed = new Histogram(seconds);
  private readonly retries = new Counter();
  private readonly stages = new Histogram(seconds);
  private readonly spaces = new Histogram(seconds);
  private readonly steps = new Counter();
  private readonly ingest = new Histogram(seconds);
  /** The steps whose stages are counted: one with documents of several jobs is told once for each. */
  private readonly staged = new WeakSet<Operation>();
  /** How many upkeeps and publishes of the folder are at work or wait to be. */
  private readonly running: Record<Beside, number> = { upkeep: 0, copy: 0 };
  private readonly commitLag = new Histogram([...seconds, 300, 1800]);
  private readonly pauses = new Counter();

  constructor() {
    this.retries.add({}, 0);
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
    if (operation === "find" && op.outcome === "ok") {
      for (const { stage, seconds } of op.stages) this.stages.observe({ stage }, seconds);
      for (const { space, seconds } of op.spaces) this.spaces.observe({ space }, seconds);
    }
  }

  step(op: Operation) {
    this.steps.add({ outcome: op.outcome });
    this.embedded(op);
    for (const lag of op.commitLag) this.commitLag.observe({}, lag);
    this.pauses.add({}, op.pauses);
    if (this.staged.has(op)) return;
    this.staged.add(op);
    for (const { stage, seconds } of op.stages) this.ingestStage(stage, seconds);
    for (const { seconds } of op.embedding) this.ingestStage("embed", seconds);
  }

  /** One stage of a job's step. */
  private ingestStage(stage: Stage, seconds: number) {
    this.ingest.observe({ stage }, seconds);
  }

  /** An upkeep or a publish of the folder began. The answer is called once it is over. */
  beside(stage: Beside): (seconds?: number) => void {
    this.running[stage]++;
    return (seconds) => {
      this.running[stage]--;
      if (seconds !== undefined) this.ingestStage(stage, seconds);
    };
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
        name: "groveindex_find_embed_duration_seconds",
        type: "histogram",
        help: "Time a space took to embed a find's words or an example. Spaces can overlap.",
        samples: this.spaces.samples(),
      },
      {
        name: "groveindex_write_queue_depth",
        type: "gauge",
        help: "Writes in progress in an index folder, and writes that wait for their turn elsewhere.",
        samples: [["", {}, tenant.waiting]],
      },
      {
        name: "groveindex_copy_requests",
        type: "counter",
        help: "Requests sent to the bucket of the index's copy and of its snapshots, by S3 operation.",
        samples: copyRequests.samples(),
      },
      {
        name: "groveindex_ingest_steps",
        type: "counter",
        help: "Ingest job steps, by outcome.",
        samples: this.steps.samples(),
      },
      {
        name: "groveindex_ingest_stage_duration_seconds",
        type: "histogram",
        help: "Time of one stage of an ingest job's step, and of the folder's work beside it. Stages can overlap.",
        samples: this.ingest.samples(),
      },
      {
        name: "groveindex_ingest_stage_running",
        type: "gauge",
        help: "Upkeeps and publishes of the folder that are not over. Their time is counted once they are.",
        samples: labelled(this.running, "stage"),
      },
      {
        name: "groveindex_ingest_commit_lag_seconds",
        type: "histogram",
        help: "Time a processed document waited to be committed.",
        samples: this.commitLag.samples(),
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
      const { backlog } = await tenant.state();
      if (backlog) {
        const { states, oldest, stagedBytes } = backlog;
        families.push(
          {
            name: "groveindex_ingest_items",
            type: "gauge",
            help: "Documents that wait to be written, and those that failed in the last 30 days.",
            samples: Object.entries(states).map(([state, n]) => ["", { state }, n]),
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
