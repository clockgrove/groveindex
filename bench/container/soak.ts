/**
 * Hours of mixed work against one server: searches, puts, replacements and removals together, with
 * the number of documents staying the same. Every sample records the server's memory, the store's
 * objects and bytes, each table's versions and files, and the time of a search and of a write. After the first hour
 * (or the first quarter of a shorter run) none of them may keep growing.
 *
 * `node bench/container/soak.ts [--minutes 240] [--documents 10000]` starts a server of its own
 * with the scripted embedder, on the bucket the variables of `bench/remote.ts` name, or on a new
 * folder without them. `bench/container/run.ts --soak` runs it against the deployed server.
 */
import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import {
  CopyObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { GroveIndexClient } from "../../src/client.ts";
import { waitForJob } from "../../src/portable.ts";
import { createKey, createMetricsKey } from "../../src/keys.ts";
import { freshPrefix, targetFromEnv } from "../remote.ts";

export interface Stored {
  objects: number;
  bytes: number;
  /** The versions and the files kept of each table, by its name. */
  tables: Record<string, { versions: number; files: number }>;
}

const PARTS = ["heap_used", "array_buffers", "native", "files"] as const;

export interface Sample extends Stored {
  minute: number;
  memory: number;
  /** The parts of it the server names, in bytes. */
  parts: Record<(typeof PARTS)[number], number>;
  /** What the LanceDB caches hold, in bytes. */
  cache: number;
  /** Processor time since the sample before, in percent of one processor. */
  cpu: number;
  /** Processor time that other machines on the same host took since then, in the same percent. */
  stolen: number;
  /** Milliseconds an embedder call took on average since the sample before. */
  embed: number;
  /** p95 since the sample before. */
  find: number;
  /** p95 until a write answered, and until a search showed what it did. */
  write: number;
  found: number;
  /** The longest search and the longest write since the sample before. */
  longest: { find: number; write: number };
  errors: number;
  /** How often the server ended and was started again since the run began. */
  restarts: number;
  /** The table that the server found damaged and has not repaired. */
  damaged?: string;
}

export interface Soak {
  client: GroveIndexClient;
  metrics: () => Promise<string>;
  stored: () => Promise<Stored>;
  /** Seconds of the processors that other machines took since the machine's start, where one can ask. */
  stolen?: () => Promise<number>;
  minutes: number;
  documents: number;
  /** Seconds between samples. */
  every?: number;
  /** Milliseconds one searcher waits between searches. There are four. */
  pause?: number;
  log?: (line: string) => void;
}

const SEARCHERS = 4;
const LOAD = 200;
/** Milliseconds the last sample waits for a server that starts again, as it does to repair its index. */
const RESTART = 300_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const p95 = (times: number[]) =>
  [...times].sort((a, b) => a - b)[Math.max(0, Math.ceil(times.length * 0.95) - 1)] ?? 0;
const mean = (values: number[]) => values.reduce((sum, n) => sum + n, 0) / values.length;

const TOPICS = ["harbour", "windmill", "lantern", "orchard", "glacier", "market", "violin", "kite"];
/** A word that only this note has, or only this version of it. */
const mark = (n: number, version?: number) =>
  version === undefined ? `mark${n}` : `mark${n}v${version}`;
const note = (n: number, version = 0) => ({
  id: `soak-${n}`,
  markdown: `# ${TOPICS[n % 8]} ${n}\n\nA ${TOPICS[(n >> 3) % 8]} beside the ${TOPICS[(n >> 6) % 8]}, number ${n}, told ${version} times. ${mark(n)} ${mark(n, version)}`,
  metadata: { version },
});

/** Counts what a store holds from its paths and sizes. */
export function counted(files: Iterable<{ path: string; bytes: number }>): Stored {
  const tables: Stored["tables"] = {};
  let [objects, bytes] = [0, 0];
  for (const file of files) {
    objects++;
    bytes += file.bytes;
    const [, name, folder] = /([^/]+)\.lance\/([^/]+)/.exec(file.path) ?? [];
    if (!name) continue;
    const table = (tables[name] ??= { versions: 0, files: 0 });
    table.files++;
    if (folder === "_versions") table.versions++;
  }
  return { objects, bytes, tables };
}

/** A search or a write that takes longer is logged with where its time went. */
const SLOW = { search: 2_000, write: 3_000 };

/**
 * A `fetch` for the client of a long run. It logs every attempt that fails or is slow: what it was,
 * when, how long, the status, the start of what a failure answered, and the server's own times.
 */
export function watched(inner: typeof fetch, log: (line: string) => void = console.log) {
  const watching: typeof fetch = async (input, init) => {
    const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
    const kind = path.endsWith("/find") ? "search" : "write";
    const [at, start] = [new Date().toISOString(), performance.now()];
    const note = (rest: object) =>
      log(
        `REQUEST ${JSON.stringify({ kind, operation: path.split("/").at(-1), at, ms: Math.round(performance.now() - start), ...rest })}`,
      );
    let response: Response;
    try {
      response = await inner(input, init);
    } catch (error) {
      note({ error: String(error).slice(0, 200) });
      throw error;
    }
    const server = {
      status: response.status,
      requestId: response.headers.get("x-request-id"),
      timing: response.headers.get("server-timing"),
    };
    if (!response.ok) note({ ...server, body: (await response.clone().text()).slice(0, 2_000) });
    else if (performance.now() - start > SLOW[kind]) note(server);
    return response;
  };
  return watching;
}

/** The sum over its labels of a counter in the text of `/metrics`. */
const total = (text: string, name: string) =>
  [...text.matchAll(new RegExp(`^${name}(?:\\{[^}]*\\})? (\\S+)$`, "gm"))].reduce(
    (sum, [, value]) => sum + Number(value),
    0,
  );

/**
 * Hours of mixed work. It fails at the first answer that says the index is damaged. A server that
 * repairs its index answers `unavailable` in place of that, so each sample asks for its restarts.
 */
export async function soak(o: Soak): Promise<Sample[]> {
  const { client, minutes, documents, every = 60, pause = 500, log = console.log } = o;
  const before = (await client.status()).server?.restarts ?? 0;
  // The server answers a put of many documents with a job.
  for (let from = 0; from < documents; from += LOAD) {
    const { job } = await client.submit({
      documents: Array.from({ length: Math.min(LOAD, documents - from) }, (_, i) => note(from + i)),
    });
    const start = Date.now();
    const sampled = setInterval(async () => {
      const at = `${((Date.now() - start) / 1000).toFixed(0)} s`;
      const status = await client.job(job).catch((error) => String(error).slice(0, 200));
      log(
        typeof status === "string"
          ? `Loading from ${from}, ${at}: ${status}`
          : `Loading from ${from}, ${at}: ${status.outcome}, ${status.embedded} embedded, ${status.committed} committed, ${status.failed} failed`,
      );
    }, 30_000);
    const { outcome } = await waitForJob(client, job).finally(() => clearInterval(sampled));
    log(`Loaded ${from + LOAD} after ${((Date.now() - start) / 1000).toFixed(0)} s for the last.`);
    if (outcome !== "committed") throw new Error(`Loading the documents ended ${outcome}.`);
  }
  let until = Date.now() + minutes * 60_000;
  const began = Date.now();
  let finds: number[] = [];
  let writes: number[] = [];
  let founds: number[] = [];
  let errors = 0;
  const timed = async (into: () => number[], work: () => Promise<unknown>) => {
    const start = Date.now();
    try {
      await work();
      into().push(Date.now() - start);
    } catch (error) {
      errors++;
      log(`An error at minute ${((start - began) / 60_000).toFixed(1)}: ${error}`);
      if ((error as { code?: unknown }).code === "store_corrupt") {
        until = 0;
        throw error;
      }
      await sleep(1_000);
    }
  };
  const searcher = async (own: number) => {
    for (let n = own; Date.now() < until; n += SEARCHERS) {
      const words = `${TOPICS[n % 8]} ${TOPICS[(n * 5) % 8]} number ${n % documents}`;
      await timed(
        () => finds,
        async () => {
          if (!(await client.find({ words, limit: 10 })).hits.length)
            throw new Error("A search found nothing.");
        },
      );
      await sleep(pause);
    }
  };
  /** Times a write until it answers, then until a search by `word` shows what it did. */
  const written = async (work: () => Promise<unknown>, word: string, present: boolean) => {
    const start = Date.now();
    let answered = false;
    await timed(
      () => writes,
      async () => {
        await work();
        answered = true;
      },
    );
    if (!answered) return;
    await timed(
      () => [],
      async () => {
        for (;;) {
          const { hits } = await client.find({ words: word, mode: "keyword", limit: 1 });
          if (hits.length > 0 === present) break;
          if (Date.now() - start > 120_000) throw new Error("A write did not show in two minutes.");
        }
        founds.push(Date.now() - start);
      },
    );
  };
  /** Each round adds a document, replaces one and removes the oldest, so the number stays. */
  const writer = async () => {
    for (let round = 0; Date.now() < until; round++) {
      const next = documents + round;
      const again = next - (round % (documents >> 1));
      await written(() => client.put(note(next)), mark(next, 0), true);
      await written(() => client.put(note(again, round)), mark(again, round), true);
      await written(() => client.remove([`soak-${round}`]), mark(round), false);
      await sleep(pause);
    }
  };
  const samples: Sample[] = [];
  let last = { cpu: Number.NaN, stolen: Number.NaN, embed: Number.NaN, embeds: Number.NaN };
  let state: Pick<Sample, "restarts" | "damaged"> = { restarts: 0 };
  /** Asks the server for it, for so long. What it said last stands when it does not answer. */
  const asked = async (wait: number) => {
    for (const start = Date.now(); ; await sleep(1_000)) {
      const answer = await client.status().catch((error) => {
        errors++;
        log(`An error at minute ${((Date.now() - began) / 60_000).toFixed(1)}: ${error}`);
      });
      if (answer) {
        const restarts = (answer.server?.restarts ?? 0) - before;
        return (state = { restarts, ...(answer.damaged && { damaged: answer.damaged.table }) });
      }
      if (Date.now() - start >= wait) return state;
    }
  };
  /** The last sample comes after the work has ended, so it has what the last requests met. */
  const sampler = async (work: Promise<unknown>) => {
    log("");
    log(
      "| Minute | Memory MB | JS heap | Buffers | Native | Files | Caches | Processor | Taken by others | Embed | Objects | MB stored | Versions and files of each table | Search p95 | Write p95 | Found p95 | Search longest | Write longest | Errors | Restarts |",
    );
    log(
      "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    );
    for (let over = false; !over; ) {
      await sleep(Math.min(every * 1_000, Math.max(0, until - Date.now())));
      over = Date.now() >= until;
      if (over) await work;
      const run = await asked(over ? RESTART : 0);
      const [text, stored, stolen] = await Promise.all([
        o.metrics(),
        o.stored(),
        o.stolen?.() ?? Number.NaN,
      ]);
      const memory = Number(/^process_resident_memory_bytes (\S+)$/m.exec(text)?.[1]);
      const parts = Object.fromEntries(
        PARTS.map((kind) => [
          kind,
          Number(
            new RegExp(`^groveindex_memory_bytes{kind="${kind}"} (\\S+)$`, "m").exec(text)?.[1],
          ),
        ]),
      ) as Sample["parts"];
      const minute = (Date.now() - began) / 60_000;
      const now = {
        cpu: total(text, "process_cpu_seconds_total"),
        stolen,
        embed: total(text, "groveindex_embed_duration_seconds_sum"),
        embeds: total(text, "groveindex_embed_duration_seconds_count"),
      };
      const seconds = (minute - (samples.at(-1)?.minute ?? 0)) * 60;
      const means = {
        cpu: ((now.cpu - last.cpu) / seconds) * 100,
        stolen: ((now.stolen - last.stolen) / seconds) * 100,
        embed: ((now.embed - last.embed) / (now.embeds - last.embeds)) * 1000,
        cache: total(text, "groveindex_cache_bytes"),
      };
      last = now;
      const sample = {
        minute,
        memory,
        parts,
        ...means,
        ...stored,
        find: p95(finds),
        write: p95(writes),
        found: p95(founds),
        longest: { find: Math.max(0, ...finds), write: Math.max(0, ...writes) },
        errors,
        ...run,
      };
      [finds, writes, founds, errors] = [[], [], [], 0];
      samples.push(sample);
      log(row(sample));
    }
  };
  const work = Promise.all([
    ...Array.from({ length: SEARCHERS }, (_, own) => searcher(own)),
    writer(),
  ]);
  await Promise.all([work, sampler(work)]);
  return samples;
}

const tablesOf = ({ tables }: Stored) =>
  Object.entries(tables)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { versions, files }]) => `${name} ${versions}/${files}`)
    .join(", ");

const row = (s: Sample) =>
  `| ${s.minute.toFixed(0)} | ${(s.memory / 1e6).toFixed(0)} | ${PARTS.map((kind) => (s.parts[kind] / 1e6).toFixed(0)).join(" | ")} | ${(s.cache / 1e6).toFixed(0)} | ${s.cpu.toFixed(0)} % | ${s.stolen.toFixed(0)} % | ${s.embed.toFixed(0)} ms | ${s.objects} | ${(s.bytes / 1e6).toFixed(0)} | ${tablesOf(s)} | ${s.find} ms | ${s.write} ms | ${s.found} ms | ${s.longest.find} ms | ${s.longest.write} ms | ${s.errors} | ${s.restarts} |`;

/** How much a measure may differ from its own first hour before it counts as growth. */
const LEVEL = 1.25;

/**
 * What kept growing: its last third is above its first after the warm-up, and its middle is too. A
 * measure that swings, as files do between two clean-ups, is not growing.
 */
export function growing(samples: Sample[]): string[] {
  const warm = Math.min(60, (samples.at(-1)?.minute ?? 0) / 4);
  const steady = samples.filter((s) => s.minute >= warm);
  const third = Math.max(1, Math.floor(steady.length / 3));
  const parts = [steady.slice(0, third), steady.slice(third, -third), steady.slice(-third)];
  const grew = (of: (s: Sample) => number, least = 0) => {
    const [first, middle, last] = parts.map((part) =>
      part.length ? mean(part.map(of)) : Number.NaN,
    ) as [number, number, number];
    return last > first * LEVEL && last - first > least && !(middle >= last) && middle > first;
  };
  const names = [...new Set(samples.flatMap((s) => Object.keys(s.tables)))].sort();
  return [
    ...(["memory", "objects", "bytes", "find", "write", "found"] as const).filter((name) =>
      grew((s) => s[name]),
    ),
    // A table of one or two files is above the level with a part of one more.
    ...names.flatMap((table) =>
      (["versions", "files"] as const)
        .filter((kind) => grew((s) => s.tables[table]?.[kind] ?? 0, 1))
        .map((kind) => `${kind} of ${table}`),
    ),
  ];
}

async function folder(dir: string): Promise<Stored> {
  const files: { path: string; bytes: number }[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    // The server can delete a file between the two looks.
    const info = await stat(path).catch(() => undefined);
    if (info) files.push({ path, bytes: info.size });
  }
  return counted(files);
}

/** The objects under a prefix of a bucket, with their sizes. */
export async function listed(client: S3Client, Bucket: string, prefix: string) {
  const files: { path: string; bytes: number }[] = [];
  let ContinuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/`, ContinuationToken }),
    );
    for (const { Key, Size } of page.Contents ?? []) files.push({ path: Key!, bytes: Size ?? 0 });
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  return files;
}

/** A bucket's prefix, reached with the variables of `bench/remote.ts`. */
export function bucketAt(prefix: string) {
  const target = targetFromEnv(process.env);
  const client = new S3Client({
    endpoint: target.endpoint,
    region: target.region ?? "auto",
    forcePathStyle: true,
  });
  const list = (under = prefix) => listed(client, target.bucket, under);
  return {
    list: () => list(),
    /** Copies all that is under another prefix here, inside the bucket. */
    fill: async (from: string) => {
      const files = await list(from);
      const left = files.values();
      await Promise.all(
        Array.from({ length: 32 }, async () => {
          for (const { path } of left)
            await client.send(
              new CopyObjectCommand({
                Bucket: target.bucket,
                Key: `${prefix}${path.slice(from.length)}`,
                CopySource: `${target.bucket}/${path.split("/").map(encodeURIComponent).join("/")}`,
              }),
            );
        }),
      );
      return files.length;
    },
    read: async (path: string) => {
      const { Body } = await client.send(
        new GetObjectCommand({ Bucket: target.bucket, Key: path }),
      );
      return Buffer.from(await Body!.transformToByteArray());
    },
    empty: async () => {
      const left = await list();
      for (let from = 0; from < left.length; from += 1000)
        await client.send(
          new DeleteObjectsCommand({
            Bucket: target.bucket,
            Delete: { Objects: left.slice(from, from + 1000).map(({ path }) => ({ Key: path })) },
          }),
        );
    },
  };
}

/**
 * What a long run showed. It fails the process when something kept growing, a request failed, or the
 * server started again or found its index damaged.
 * Caches still fill in the first hour, so growth in less than three hours is told and fails nothing.
 */
export function verdict(samples: Sample[]): string[] {
  const grew = growing(samples);
  const failed = samples.reduce((n, s) => n + s.errors, 0);
  const short = (samples.at(-1)?.minute ?? 0) < 180;
  const restarts = Math.max(0, ...samples.map((s) => s.restarts));
  const damaged = samples.findLast((s) => s.damaged !== undefined)?.damaged;
  if ((grew.length && !short) || failed || restarts || damaged) process.exitCode = 1;
  return [
    "",
    short
      ? `Too short to say whether anything keeps growing: that takes three hours. Grew so far: ${grew.join(", ") || "nothing"}.`
      : grew.length
        ? `Kept growing: ${grew.join(", ")}.`
        : "Nothing kept growing.",
    ...(["find", "write"] as const).map((kind) => {
      const of = samples.toSorted((a, b) => b.longest[kind] - a.longest[kind])[0];
      return `The longest ${kind === "find" ? "search" : "write"}: ${of?.longest[kind]} ms, by minute ${of?.minute.toFixed(0)}.`;
    }),
    `Requests that failed: ${failed}.`,
    `Times the server ended and was started again, as it does to repair a damaged index: ${restarts}.`,
    ...(damaged === undefined
      ? []
      : [`The server found its index damaged, in the table ${damaged}.`]),
  ];
}

async function main() {
  const { values } = parseArgs({
    options: {
      minutes: { type: "string", default: "240" },
      documents: { type: "string", default: "10000" },
      every: { type: "string", default: "60" },
    },
  });
  const dir = await mkdtemp(join(tmpdir(), "soak-"));
  const remote = process.env.BENCH_REMOTE_BUCKET ? targetFromEnv(process.env) : undefined;
  const prefix = `${remote?.prefix ?? freshPrefix()}/soak`;
  const [writer, metrics] = [createKey({ scope: "write", label: "soak" }), createMetricsKey()];
  const child = spawn(process.execPath, ["src/cli.ts", "serve", "--json"], {
    env: {
      ...process.env,
      GROVEINDEX_EMBEDDER: "scripted",
      GROVEINDEX_PORT: "0",
      GROVEINDEX_INDEX: join(dir, "store"),
      ...(remote && {
        GROVEINDEX_COPY: `s3://${remote.bucket}/${prefix}`,
        GROVEINDEX_COPY_ENDPOINT: remote.endpoint,
        GROVEINDEX_COPY_REGION: remote.region ?? "auto",
        GROVEINDEX_SAVED_IN_COPY: "true",
      }),
      GROVEINDEX_CONFIG_JSON: JSON.stringify({
        keys: [writer.entry],
        metricsKeys: [metrics.entry],
      }),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  try {
    const url = await new Promise<string>((resolve, reject) => {
      child.once("exit", () => reject(new Error("The server stopped.")));
      let output = "";
      child.stdout.on("data", (chunk) => {
        output += chunk;
        if (output.includes("\n")) resolve(JSON.parse(output.split("\n", 1)[0]!).url);
      });
    });
    const samples = await soak({
      client: new GroveIndexClient({ url, key: writer.secret, fetch: watched(fetch) }),
      metrics: async () =>
        (
          await fetch(`${url}/metrics`, { headers: { authorization: `Bearer ${metrics.secret}` } })
        ).text(),
      stored: remote
        ? async () => counted(await bucketAt(prefix).list())
        : () => folder(join(dir, "store")),
      minutes: Number(values.minutes),
      documents: Number(values.documents),
      every: Number(values.every),
    });
    for (const line of verdict(samples)) console.log(line);
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
