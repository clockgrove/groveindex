/**
 * Measures the Cloudflare template at each container size and prints the rows of docs/bench.md:
 * `node bench/container/run.ts [--documents 100000] [--queries 200] [--out file]`.
 * It deploys two Workers, the template's and the caller beside it, and removes both and the server's
 * container at the end. Each run measures a copy of the kept collection. `--remove` only removes what the run of `BENCH_NAME` left, its own index
 * included. `--proof` checks removal, filters, kills and the repair of a damaged index on one size and image in place of
 * the times, and `--soak <minutes>` works that long. `--changes <minutes>` changes fields that long. `--load <documents>` loads that many short notes. `--awake <minutes>` checks that the full image is
 * always on, and leaves it without requests that long. `--region ENAM` keeps the container in one of
 * Cloudflare's regions, and stops the run when the bucket is in another. `--awake` makes its own there.
 * `--here` runs the server in Docker on this machine instead, with the processors and memory of the
 * size and this machine's disk.
 * `--measure` names the parts to measure, of `searches flat quality indexes lookups starts writes`, or
 * `all`. Each has its own downloads of the index, so those of a large one are runs of their own.
 * The images must be built (`node scripts/image.ts`) and the collections there (build.ts).
 */
import { type ChildProcess, execFile, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";
import { appendFile, cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { GroveIndexClient, mintToken } from "../../src/client.ts";
import {
  BGE_MANIFEST,
  CLAP_MANIFEST,
  MODEL_MANIFEST,
  type ModelManifest,
  TEXT_MANIFEST,
} from "../../src/model-manifest.ts";
import { loadClap } from "../../src/clap.ts";
import type { FindQuery } from "../../src/contract/find.ts";
import { setupModel } from "../../src/setup.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { prepare } from "./account.ts";
import { awake, type Route, type State, started } from "./awake.ts";
import { erased, load, restarted, startMs, tooSlow, woken } from "./restart.ts";
import { bucketAt, counted, soak, verdict, watched } from "./soak.ts";
import { BENCH_FIELDS, DOCUMENTS, HOSTED, type Image, prefixOf } from "./build.ts";
import { BESIDE, idOf, queries, sentences } from "./collection.ts";
import { ServerHere } from "./here.ts";
import { indexes } from "./indexes.ts";
import { besideLookup, type Lookup, lookups } from "./lookups.ts";
import { percentile } from "./percentile.ts";
import { changing, filtered, guarded, killed, loaded, removal, repaired, still } from "./proof.ts";
import { restore } from "../../src/bucket-copy.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import { type Quality, quality, vectorsOf } from "./quality.ts";
import { inNumbers, type SizeInNumbers, sizeOf } from "./size.ts";
import { type Save, saySlowest } from "./slow.ts";
import { values as settingsOf } from "../../deploy/cloudflare/src/plan.ts";
import { type Added, type FailedAdd, THROUGH, type Timings } from "./src/index.ts";

const root = join(import.meta.dirname, "../..");
/** The sizes that hold each image, smallest first. */
export const SIZES: Record<Image, string[]> = {
  full: ["standard-2", "standard-3", "standard-4"],
  slim: ["basic", "standard-1", "standard-2"],
};
/** Where the caller's Worker runs for a region of the server: Cloudflare takes the place nearest to it. */
const CALLER_BESIDE: Record<string, string | undefined> = {
  WNAM: "aws:us-west-2",
  ENAM: "aws:us-east-1",
  WEUR: "aws:eu-west-1",
};
/** Warm searches by words: 95 of 100 end to end, at `CONCURRENCY` at a time. */
export const CEILING_MS = 500;
/** The interactive ceiling: the same 95 of 100, by words and with a picture. */
export const INTERACTIVE_MS = 1000;
const CONCURRENCY = 4;
// Runs of different kinds go side by side, and each removes only what it deployed.
const NAME = process.env.BENCH_NAME || "groveindex-bench";
export const SERVER = `${NAME}-server`;
const DRIVER = `${NAME}-driver`;
/** Where a run keeps an index of its own. container-bench.yml writes the storage check's there too. */
export const PREFIX = `groveindex-bench/proof-${NAME}`;
/** The always-on check's own bucket, beside the ones that keep the collections. */
const AWAKE_BUCKET = `${NAME}-awake`;

/** What scripts/image.ts calls the images of this checkout. */
const imageOf = (image: Image) => `groveindex:built${image === "slim" ? "-slim" : ""}`;

const STAGES = ["embed", "words", "vectors", "freshness", "rows", "rerank"] as const;

/** The samples of a server's metrics, by name and labels. */
const samplesOf = (text: string) =>
  new Map(
    text.split("\n").map((line): [string, number] => {
      const at = line.lastIndexOf(" ");
      return [line.slice(0, at), Number(line.slice(at + 1))];
    }),
  );

/** The requests a server sent to its bucket between two readings of its metrics, by S3 operation. */
export function toBucket(before: string, after: string): Map<string, number> {
  const from = samplesOf(before);
  return new Map(
    [...samplesOf(after)].flatMap(([name, value]) => {
      const operation = /^groveindex_copy_requests_total\{operation="(\w+)"\}$/.exec(name)?.[1];
      const sent = value - (from.get(name) ?? 0);
      return operation && sent > 0 ? [[operation, sent]] : [];
    }),
  );
}

/** A server's metrics at four moments, for the requests that its searches alone sent. */
export interface Readings {
  /** Before and after a time without a search. */
  idle: string;
  rested: string;
  /** Once the first searches have filled the caches, and after the measured ones. */
  warmed: string;
  after: string;
}

/**
 * The requests to the bucket for each of `finds` measured searches, by S3 operation. In brackets
 * all of them, and what the server sends without a search in the same time: `share` of the rest.
 */
export function requestsPerFind(read: Readings, finds: number, share: number): string {
  const rest = toBucket(read.idle, read.rested);
  const during = toBucket(read.warmed, read.after);
  const cells = [...new Set([...rest.keys(), ...during.keys()])].sort().map((name) => {
    const sent = during.get(name) ?? 0;
    const each = Number((sent / finds).toFixed(3));
    return `${name} ${each} (${sent} in all, ${Math.round((rest.get(name) ?? 0) * share)} at rest)`;
  });
  return cells.join(", ") || "none";
}

/**
 * Times searches, and counts what the server asks of the bucket meanwhile. It looks at the bucket
 * without a search too, so the same is counted at rest first. The cells are how many searches were
 * measured, the requests for each and the server's memory right after them, in MB.
 */
export async function withRequests<T extends Pick<Timings, "ms">>(o: {
  metrics: () => Promise<string>;
  restMs: number;
  /** Calls `warmed` once the caches are filled. */
  search: (warmed: () => Promise<void>) => Promise<T>;
}): Promise<{ timings: T; cells: [searches: number, requests: string, memory: number] }> {
  const [idle, atRest] = [await o.metrics(), performance.now()];
  await sleep(o.restMs);
  const [rested, restMs] = [await o.metrics(), performance.now() - atRest];
  let [warmed, start] = ["", 0];
  const timings = await o.search(async () => {
    [warmed, start] = [await o.metrics(), performance.now()];
  });
  const share = (performance.now() - start) / restMs;
  const after = await o.metrics();
  const finds = timings.ms.length;
  const sent = requestsPerFind({ idle, rested, warmed, after }, finds, share);
  const held = samplesOf(after).get("process_resident_memory_bytes") ?? Number.NaN;
  return { timings, cells: [finds, sent, Math.round(held / 1e6)] };
}

/**
 * Asks the searches a batch at a time. The first batch fills the caches a warm server has, so its
 * times are left out, and `warmed` is called after it. It ends at a batch in which one failed.
 */
export async function warmTimes<T extends Timings>(o: {
  queries: FindQuery[];
  batch: number;
  find: (queries: FindQuery[]) => Promise<T>;
  warmed?: () => Promise<unknown>;
}): Promise<Pick<Timings, "ms" | "hits" | "errors"> & { last?: T }> {
  const all = { ms: [] as number[], hits: [] as number[], errors: [] as string[] };
  let last: T | undefined;
  for (let from = 0; from < o.queries.length; from += o.batch) {
    last = await o.find(o.queries.slice(from, from + o.batch));
    if (from === 0 && last.errors.length === 0) {
      await o.warmed?.();
      continue;
    }
    all.ms.push(...last.ms);
    all.hits.push(...last.hits);
    all.errors.push(...last.errors);
    if (last.errors.length > 0) break;
  }
  return { ...all, ...(last && { last }) };
}

/**
 * Whether to stop waiting for a server to get ready. One without an index has 20 quick attempts, or
 * 30 minutes of slow ones. One with an index has the time to download it and to open it.
 */
export function givenUp(attempt: number, waitedMs: number, bytes: number): boolean {
  if (bytes) return waitedMs > startMs(bytes);
  return attempt >= 20 || waitedMs > 30 * 60_000;
}

/** What a run can measure. */
export const MEASURES = [
  "flat",
  "searches",
  "quality",
  "indexes",
  "lookups",
  "starts",
  "writes",
] as const;
export type Measure = (typeof MEASURES)[number];

/** The parts that `--measure` names. */
export function measuresOf(given: string): Set<Measure> {
  const names = given === "all" ? [...MEASURES] : given.split(" ").filter(Boolean);
  const wrong = names.find((name) => !(MEASURES as readonly string[]).includes(name));
  if (wrong !== undefined || !names.length)
    throw new Error(`--measure takes all, or some of ${MEASURES.join(" ")}.`);
  return new Set(names as Measure[]);
}

/**
 * The servers that a run deploys at a size, one after the other: one that compares every vector, one
 * that uses its vector indexes, and one of the second collection.
 */
export type Server = "flat" | "indexed" | "beside";
const SERVERS: Record<Server, string> = {
  flat: "the server that compares every vector",
  indexed: "the server that uses its indexes",
  beside: "the server of the second collection",
};

/** What a run does for an image. `measureSizes` says when. */
export interface Work {
  /** Puts a fresh copy of the collection in the bucket, for the servers of the next size. */
  copy(): Promise<unknown>;
  /** Deploys a server in place of the one before. */
  deploy(size: string, server: Server): Promise<unknown>;
  /** Waits for it, and rejects when it never gets ready. */
  ready(): Promise<unknown>;
  /** Writes down that it never got ready. */
  never(size: string, server: Server, error: unknown): void;
  flat(size: string): Promise<unknown>;
  searches(size: string): Promise<unknown>;
  /** Reads the copy once for these parts. `quality` searches the server too, `indexes` does not. */
  compare(parts: ("quality" | "indexes")[]): Promise<unknown>;
  lookups(size: string): Promise<unknown>;
  /** `smallest` is whether no smaller size ran the server. */
  starts(size: string, smallest: boolean): Promise<unknown>;
  writes(size: string, smallest: boolean): Promise<unknown>;
  /** The last look at the server with its indexes. */
  end(size: string): Promise<unknown>;
  beside(size: string): Promise<unknown>;
}

/**
 * Measures the parts at each size, smallest first: what docs/bench.md needs comes before the starts.
 * A server that never gets ready ends neither the size nor the run, as the next one still can.
 * Returns the servers that no size ran.
 */
export async function measureSizes(
  sizes: string[],
  measures: Set<Measure>,
  work: Work,
): Promise<Server[]> {
  const indexed = (["searches", "quality", "lookups", "starts", "writes"] as const).some((part) =>
    measures.has(part),
  );
  const wanted: Server[] = [
    ...(measures.has("flat") ? (["flat"] as const) : []),
    ...(indexed ? (["indexed"] as const) : []),
    ...(measures.has("lookups") ? (["beside"] as const) : []),
  ];
  const ran = new Set<Server>();
  const runs = async (size: string, server: Server) => {
    await work.deploy(size, server);
    try {
      await work.ready();
    } catch (error) {
      work.never(size, server, error);
      return false;
    }
    ran.add(server);
    return true;
  };
  const compared = (["quality", "indexes"] as const).filter((part) => measures.has(part));
  // Without a server to start, one copy is enough.
  for (const size of wanted.length ? sizes : sizes.slice(0, 1)) {
    await work.copy();
    if (measures.has("flat") && (await runs(size, "flat"))) await work.flat(size);
    if (!indexed) continue;
    const smallest = !ran.has("indexed");
    if (!(await runs(size, "indexed"))) continue;
    if (measures.has("searches")) await work.searches(size);
    // Before notes are added: what the bucket holds is compared with what the server finds.
    if (smallest && compared.length) await work.compare(compared);
    if (measures.has("lookups")) await work.lookups(size);
    // Each start downloads the index again, so what the others measure is there by now.
    if (measures.has("starts")) await work.starts(size, smallest);
    if (measures.has("writes")) await work.writes(size, smallest);
    await work.end(size);
    // A server serves one collection, so the other needs a server of its own on the same index.
    if (measures.has("lookups") && !ran.has("beside") && (await runs(size, "beside")))
      await work.beside(size);
  }
  // The copy alone is read for them, so they need no server that ran.
  if (measures.has("indexes") && !ran.has("indexed")) await work.compare(["indexes"]);
  return wanted.filter((server) => !ran.has(server));
}

/**
 * Measures each image in turn. One whose servers never got ready does not keep the next from its
 * turn. Returns a sentence for each image that lacks a server.
 */
export async function measureImages(
  images: Image[],
  measure: (image: Image) => Promise<Server[]>,
): Promise<string[]> {
  const lacking: string[] = [];
  for (const image of images) {
    const missing = await measure(image);
    if (missing.length)
      lacking.push(
        `No size runs ${missing.map((server) => SERVERS[server]).join(", or ")}, for the ${image} image.`,
      );
  }
  return lacking;
}

/** A section of the report, or nothing when its table has no rows. */
export const filled = (lines: string[]): string[] =>
  /^\|( -+:? \|)+$/.test(lines.at(-1) ?? "") ? [] : lines;

/** The spaces that embed an image's searches, by the names its server's metrics give them. */
const SPACES: Record<Image, string[]> = {
  full: [MODEL_MANIFEST.id, TEXT_MANIFEST.id, CLAP_MANIFEST.id],
  slim: [`${HOSTED.route}/${HOSTED.vendor}/${HOSTED.model}`],
};

/**
 * What a server's metrics say one search took on average, between two readings of them, in
 * milliseconds. `spaces` are those the server embeds with.
 */
export function perSearch(before: string, after: string, spaces: string[]) {
  const [from, to] = [samplesOf(before), samplesOf(after)];
  const grew = (name: string) => (to.get(name) ?? 0) - (from.get(name) ?? 0);
  const request = "groveindex_request_duration_seconds";
  const searches = grew(`${request}_count{operation="find"}`);
  const mean = (sum: number) => (sum * 1000) / searches;
  return {
    server: mean(grew(`${request}_sum{operation="find"}`)),
    /** Of the whole process, so more than one processor's worth where several work at once. */
    processor: mean(grew("process_cpu_seconds_total")),
    /** What each model took to embed the searches, by the name of its space. */
    models: Object.fromEntries(
      spaces.flatMap((space) => {
        const spent = grew(`groveindex_find_embed_duration_seconds_sum{space="${space}"}`);
        return spent > 0 ? [[space, mean(spent)]] : [];
      }),
    ) as Record<string, number>,
    stages: Object.fromEntries(
      STAGES.map((stage) => [
        stage,
        mean(grew(`groveindex_find_stage_duration_seconds_sum{stage="${stage}"}`)),
      ]),
    ) as Record<(typeof STAGES)[number], number>,
  };
}

type Spent = ReturnType<typeof perSearch>;

/**
 * The rows that say where a search's time went, alone and among several. What a search takes longer
 * among several than alone, it waited.
 */
export function explanation(
  what: string,
  runs: { alone: Run; together: Run & { concurrency: number } },
): string[] {
  const { alone, together } = runs;
  const row = ({ p50, spent }: Run, concurrency: number, waiting: string) => {
    const models = Object.entries(spent.models).map(([space, ms]) => `${space} ${Math.round(ms)}`);
    const cells = [
      p50,
      models.join(", ") || "none",
      ...STAGES.map((stage) => Math.round(spent.stages[stage])),
      Math.round(spent.server),
      Math.round(spent.processor),
      waiting,
    ];
    return `| ${what} | ${concurrency} | ${cells.join(" | ")} |`;
  };
  const waited = Math.round(together.spent.server - alone.spent.server);
  return [row(together, together.concurrency, String(waited)), row(alone, 1, "")];
}
interface Run {
  /** The median as the caller saw it. */
  p50: number;
  spent: Spent;
}

export interface Row {
  image: Image;
  size: string;
  words: number;
  like?: number;
}

/** A row of the server's disk in MiB, with the folder's most as a multiple of the index in the bucket. */
export function diskRow(
  image: Image,
  size: string,
  documents: number,
  indexBytes: number,
  disk: { size: number; before: number; most: number; folder: number; folderMost: number },
): string {
  const index = indexBytes / 2 ** 20;
  const { before, most, folder, folderMost } = disk;
  const cells = [documents, disk.size, before, most, Math.round(index), folder, folderMost];
  return `| ${image} | \`${size}\` | ${cells.join(" | ")} | ${(folderMost / index).toFixed(1)} |`;
}

/** The smallest size whose searches by words are within the ceiling, if one is. */
export const smallest = (rows: Row[], image: Image): string | undefined =>
  rows.find((r) => r.image === image && r.words <= CEILING_MS)?.size;

/** By how much a size's searches miss the interactive ceiling. Empty for a size that meets it. */
const misses = ({ words, like }: Row): string[] =>
  Object.entries({ words, picture: like }).flatMap(([kind, ms]) =>
    ms !== undefined && ms > INTERACTIVE_MS ? [`${kind} by ${ms - INTERACTIVE_MS} ms`] : [],
  );

/** The smallest size within the interactive ceiling, if one is. */
export const interactive = (rows: Row[], image: Image): string | undefined =>
  rows.find((r) => r.image === image && !misses(r).length)?.size;

/** Names the smallest of the measured sizes within each bar, or says how far each is from it. */
export function named(rows: Row[], image: Image): string[] {
  const own = rows.filter((r) => r.image === image);
  const kinds = own.some((r) => r.like !== undefined) ? "words and with a picture" : "words";
  const [size, words] = [interactive(rows, image), smallest(rows, image)];
  const sizes = own.map((r) => `\`${r.size}\``).join(", ");
  const gaps = own.map((r) => `\`${r.size}\` misses it for ${misses(r).join(" and ")}`);
  return [
    `Interactive ceiling, 95% of searches by ${kinds} within ${INTERACTIVE_MS} ms, ${image} image: ${size ? `the smallest measured size that meets it is \`${size}\`` : `no measured size meets it. ${gaps.join("; ")}`}.`,
    `95% of searches by words within ${CEILING_MS} ms, ${image} image: ${words ? `the smallest is \`${words}\`` : "none"} of the measured sizes ${sizes}.`,
  ];
}

const SAID = { words: "Words", like: "One image `like`" };
/** For each kind of search, the smallest size within the interactive ceiling, or the nearest one and its gap. */
export function verdicts(rows: Row[], image: Image, documents: number): string[] {
  return (["words", "like"] as const).flatMap((kind) => {
    const all = rows.flatMap((row) => {
      const ms = row[kind];
      if (row.image !== image || ms === undefined) return [];
      return [{ size: row.size, over: Math.max(0, ms - INTERACTIVE_MS) }];
    });
    if (!all.length) return [];
    // The sizes go up, so of equals the first is the smallest.
    const found = all.reduce((best, one) => (best.over <= one.over ? best : one));
    const what = `${SAID[kind]}, ${documents.toLocaleString("en-US")} documents, the ${image} image:`;
    return found.over
      ? `${what} no size measured has a p95 within ${INTERACTIVE_MS} ms. The nearest, \`${found.size}\`, is ${found.over} ms over.`
      : `${what} \`${found.size}\` is the smallest size measured with a p95 within ${INTERACTIVE_MS} ms.`;
  });
}

/** The longest time that a stage took in these `Server-Timing` headers, in milliseconds. */
export const longest = (timings: (string | null)[], stage: string): number =>
  Math.max(
    ...timings.map((timing) =>
      Number(new RegExp(`(?:^|, )${stage};dur=([\\d.]+)`).exec(timing ?? "")?.[1] ?? 0),
    ),
  );

/** The template's settings with the bench's own over them. */
export function serverConfig(
  template: string,
  o: {
    size: string | SizeInNumbers;
    bucket: string;
    vars: Record<string, string>;
    region?: string;
  },
) {
  const config = JSON.parse(template.replace(/^\s*\/\/.*$/gm, ""));
  config.name = SERVER;
  config.main = "src/bench.js";
  config.vars.SERVER_SIZE = o.size;
  config.vars.SERVER_LOCATION = o.region?.toLowerCase() ?? "";
  config.r2_buckets[0].bucket_name = o.bucket;
  Object.assign(config.vars, o.vars);
  return config;
}

/**
 * Text without the account's id or its `workers.dev` name. GitHub hides the id only where it is
 * whole, and wrangler cuts long values short.
 */
export function redacted(text: string, account = process.env.CLOUDFLARE_ACCOUNT_ID ?? ""): string {
  let clean = text.replaceAll(/[\w.-]+\.workers\.dev/g, "<a Worker>");
  // From the longest piece down, so that none leaves a shorter one behind.
  for (let length = account.length; length >= 4; length--)
    for (const piece of new Set([account.slice(0, length), account.slice(-length)]))
      clean = clean.replaceAll(piece, "<account>");
  return clean;
}

export function run(cwd: string, command: string, args: string[], input?: string): string {
  const { status, stdout, stderr } = spawnSync(command, args, { cwd, encoding: "utf8", input });
  if (status !== 0)
    throw new Error(redacted(`${command} ${args[0]} failed:\n${stdout}\n${stderr}`));
  return stdout;
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name}`);
  return value;
}

/** Prints what the server's Worker logs of its starts, stops, failures and repeated requests. */
export function followed(dir: string): ChildProcess {
  const args = ["node_modules/wrangler/bin/wrangler.js", "tail", SERVER, "--format", "json"];
  const tail = spawn(process.execPath, args, { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
  tail.on("error", (error) => console.error(`The Worker's log is not followed. ${error}`));
  tail.on("exit", (code) => {
    if (code) console.error(`The Worker's log is no longer followed (${code}).`);
  });
  tail.stdout?.setEncoding("utf8").on("data", (text: string) => {
    for (const [line] of text.matchAll(
      /(Started|Stopping) the server[^"]*|The server (stopped|did not|could not)[^"]*|Asked again[^"]*/g,
    ))
      console.log(redacted(line));
  });
  return tail;
}

/** The images of a Worker's server in Cloudflare's registry, each with its tag, oldest first. */
export function images(wrangler: (args: string[]) => string, worker: string): string[] {
  const own = `${worker.toLowerCase()}-groveindexserver-`;
  const listed = wrangler(["containers", "images", "list", "--filter", own, "--json"]);
  const all: { name: string; tags: string[] }[] = JSON.parse(listed.slice(listed.indexOf("[")));
  // The filter is a pattern that can match in the middle of a name.
  return all
    .filter(({ name }) => name.startsWith(own))
    .flatMap(({ name, tags }) => tags.map((tag) => `${name}:${tag}`))
    .sort();
}

/**
 * Deletes both Workers, then the server's container application, which outlives its Worker and bills
 * while it runs, and its images. The Worker goes first, as its cron trigger and its Durable Object's alarm would start the
 * container again. The Workers go through the API, as `wrangler delete` also needs access to KV.
 * With `keepImages` a next deploy finds its image: Cloudflare can take one that is deleted and
 * pushed again as still gone.
 */
export async function remove(
  wrangler: (args: string[]) => string,
  o: {
    account: string;
    token: string;
    fetcher?: typeof fetch;
    waitMs?: number;
    keepImages?: boolean;
  },
): Promise<string[]> {
  const failures: string[] = [];
  const attempt = async (what: string, work: () => unknown) => {
    try {
      await work();
    } catch (error) {
      failures.push(`${what} was not removed: ${error}`);
    }
  };
  for (const name of [DRIVER, SERVER]) {
    await attempt(`The Worker ${name}`, async () => {
      const { ok, status } = await (o.fetcher ?? fetch)(
        `https://api.cloudflare.com/client/v4/accounts/${o.account}/workers/scripts/${name}?force=true`,
        { method: "DELETE", headers: { authorization: `Bearer ${o.token}` } },
      );
      if (!ok && status !== 404) throw new Error(`status ${status}`);
    });
  }
  await attempt("The container", async () => {
    const left = () => {
      const listed = wrangler(["containers", "list", "--per-page", "100", "--json"]);
      const all: { id: string; name: string }[] = JSON.parse(listed.slice(listed.indexOf("[")));
      return all.filter((c) => c.name.startsWith(SERVER));
    };
    const found = left();
    for (const { id, name } of found) {
      await attempt(`The container ${name}`, () => wrangler(["containers", "delete", id]));
    }
    for (let look = 1; found.length && left().length; look++) {
      if (look === 6) throw new Error("it is still listed");
      await sleep(o.waitMs ?? 5_000);
    }
  });
  if (o.keepImages) return failures;
  // The registry keeps what each deploy pushed, and an account holds 50 GB.
  await attempt("The images", async () => {
    for (const image of images(wrangler, SERVER))
      await attempt(`The image ${image}`, () => {
        try {
          wrangler(["containers", "images", "delete", image, "-y"]);
        } catch (error) {
          // The registry can still list an image that is gone.
          if (!/Failed to (delete|retrieve info for) .*: 404\b/.test(String(error))) throw error;
        }
      });
  });
  return failures;
}

export const newKey = (...args: string[]): { secret: string; entry: { keyId: string } } =>
  JSON.parse(run(root, process.execPath, ["src/cli.ts", ...args, "--json"]));

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A connection to the caller that drops says nothing about the server, and must not end hours of work. */
async function reached<T>(what: string, ask: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await ask();
    } catch (error) {
      if (!(error instanceof TypeError) || attempt === 5) throw error;
      console.log(
        redacted(`${what}: ${error.message}, ${(error.cause as Error)?.message}. Asked again.`),
      );
      await sleep(attempt * 2_000);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      documents: { type: "string", default: String(DOCUMENTS) },
      queries: { type: "string", default: "200" },
      images: { type: "string", default: "full" },
      out: { type: "string" },
      remove: { type: "boolean", default: false },
      proof: { type: "boolean", default: false },
      soak: { type: "string", default: "0" },
      awake: { type: "string", default: "0" },
      load: { type: "string", default: "0" },
      size: { type: "string", default: "standard-4" },
      short: { type: "boolean", default: false },
      changes: { type: "string", default: "0" },
      region: { type: "string" },
      here: { type: "boolean", default: false },
      measure: { type: "string", default: "all" },
    },
  });
  const [documents, count] = [values.documents, values.queries].map(Number) as [number, number];
  const images = values.images.split(" ") as Image[];
  const measures = measuresOf(values.measure);
  const sizesOf = (image: Image) => (values.size === "every" ? SIZES[image] : [values.size]);
  if (values.here && (values.proof || [values.soak, values.awake, values.load].some(Number)))
    throw new Error("A server on this machine is only measured.");
  const account = required("CLOUDFLARE_ACCOUNT_ID");
  const token = required("CLOUDFLARE_API_TOKEN");
  const dir = await mkdtemp(join(tmpdir(), "container-bench-"));
  const wrangler = (args: string[]) =>
    run(dir, process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args]);
  const deployServer = () => {
    const deploy = () =>
      run(dir, process.execPath, ["deploy.ts", "--secrets-file", "secrets.json"]);
    let said: string;
    try {
      said = deploy();
    } catch (error) {
      // Cloudflare stopped half-way, and asks for the same deploy again.
      if (!String(error).includes("Re-run the same `wrangler deploy`")) throw error;
      said = deploy();
    }
    console.log(/^The bucket .*$/m.exec(said)?.[0]);
  };
  await cp(join(root, "deploy/cloudflare"), dir, { recursive: true });
  await cp(join(import.meta.dirname, "src/server.js"), join(dir, "src/bench.js"));
  await cp(join(import.meta.dirname, "src/ask.ts"), join(dir, "src/ask.ts"));
  run(dir, "npm", ["ci", "--ignore-scripts"]);
  const own = values.here ? new ServerHere(SERVER, dir) : undefined;
  let tail: ChildProcess | undefined;
  const follow = () => {
    tail = followed(dir);
  };
  const removeAll = async (keepImages = false) => {
    if (own) return own.end();
    tail?.kill();
    for (const failure of await remove(wrangler, { account, token, keepImages })) {
      console.error(failure);
      process.exitCode = 1;
    }
  };
  /** Deletes the bucket that the always-on check makes, with what it holds. */
  const removeBucket = async () => {
    const url = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${AWAKE_BUCKET}`;
    const headers = { authorization: `Bearer ${token}` };
    if ((await fetch(url, { headers })).status === 404) return;
    const keys = await prepare({ ...process.env, IMAGES: "full" });
    Object.assign(process.env, keys, { BENCH_REMOTE_BUCKET: AWAKE_BUCKET });
    await bucketAt(PREFIX).empty();
    const { ok, status } = await fetch(url, { method: "DELETE", headers });
    if (ok) return console.log(`Removed the bucket ${AWAKE_BUCKET}.`);
    console.error(`The bucket ${AWAKE_BUCKET} was not removed: status ${status}`);
    process.exitCode = 1;
  };
  if (values.remove) {
    await removeAll();
    if (process.env.BENCH_REMOTE_BUCKET) await bucketAt(PREFIX).empty();
    await removeBucket();
    const listed = wrangler(["containers", "list", "--per-page", "100", "--json"]);
    const containers: { name: string }[] = JSON.parse(listed.slice(listed.indexOf("[")));
    const list = async (path: string) => {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${account}/${path}`,
        { headers: { authorization: `Bearer ${token}` } },
      );
      if (!response.ok) return `not listed (status ${response.status})`;
      const { result } = (await response.json()) as {
        result: { id: string }[] | { buckets: { name: string }[] };
      };
      const names = Array.isArray(result)
        ? result.map((worker) => worker.id)
        : result.buckets.map((bucket) => bucket.name);
      return names.join(", ") || "none";
    };
    console.log(`Containers left: ${containers.map((c) => c.name).join(", ") || "none"}`);
    console.log(`Workers left: ${await list("workers/scripts")}`);
    console.log(`Buckets: ${await list("r2/buckets")}`);
    await rm(dir, { recursive: true, force: true });
    return;
  }

  // A bucket keeps the area it was made in, so the check that needs one beside the server has its own.
  if (Number(values.awake)) process.env.BENCH_REMOTE_BUCKET = AWAKE_BUCKET;
  const bucket = required("BENCH_REMOTE_BUCKET");
  const lines = await sentences();

  const api = newKey("keys", "new");
  const writer = newKey("keys", "new", "--scope", "write");
  const signing = newKey("signing-keys", "new", "--max-token-lifetime", "300");
  const metrics = newKey("metrics-keys", "new");
  const benchKey = randomBytes(32).toString("hex");

  let driver = "";
  /** Reaches the caller's Worker. */
  let reach: typeof fetch = fetch;
  /** The airport code of the place where the caller's Worker ran, when Cloudflare placed it. */
  let caller: string | undefined;
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const ask = async () => {
      const response = await reach(`${driver}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${benchKey}` },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      caller = response.headers.get("cf-placement")?.split("-").at(-1);
      return { response, text: await response.text() };
    };
    const { response, text } = await reached(path, ask);
    if (!response.ok) throw new Error(redacted(`${path}: ${response.status} ${text}`));
    return (path === "/metrics" ? text : JSON.parse(text)) as T;
  };

  /**
   * Deploys the server at a size, and the caller. The last size goes first: while Cloudflare swaps
   * one container for another, the old one answers and then fails.
   */
  async function deploy(
    image: Image,
    size: string,
    { collection, exact }: { collection?: string; exact?: boolean } = {},
  ) {
    const template = await readFile(join(root, "deploy/cloudflare/wrangler.jsonc"), "utf8");
    const config = serverConfig(template, {
      size: sizeOf(size),
      bucket,
      region: values.region,
      vars: {
        GROVEINDEX_COPY: `s3://${bucket}/${PREFIX}`,
        GROVEINDEX_COPY_ENDPOINT: required("BENCH_REMOTE_ENDPOINT"),
        ...(collection && { GROVEINDEX_COLLECTION: collection }),
        ...(exact && { GROVEINDEX_EXACT_VECTORS: "true" }),
        ...(image === "slim" && {
          GROVEINDEX_EMBEDDER: SPACES.slim[0]!,
          CLOUDFLARE_ACCOUNT_ID: account,
          CLOUDFLARE_GATEWAY_ID: required("CLOUDFLARE_GATEWAY_ID"),
        }),
      },
    });
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify(config));
    const secrets = {
      GROVEINDEX_CONFIG_JSON: JSON.stringify({
        keys: [api.entry, writer.entry],
        fields: { group: "string", ...BENCH_FIELDS },
        signingKeys: [signing.entry],
        tokenLifetimeCeilingS: 300,
        metricsKeys: [metrics.entry],
      }),
      AWS_ACCESS_KEY_ID: required("AWS_ACCESS_KEY_ID"),
      AWS_SECRET_ACCESS_KEY: required("AWS_SECRET_ACCESS_KEY"),
      ...(image === "slim" && { GROVEINDEX_EMBEDDER_KEY: token }),
    };
    const keys = {
      BENCH_KEY: benchKey,
      SIGNING_KEY_ID: signing.entry.keyId,
      SIGNING_KEY: signing.secret,
      API_KEY: api.secret,
      WRITE_KEY: writer.secret,
      METRICS_KEY: metrics.secret,
    };
    // Asked once the server is deployed, which can make the bucket.
    const varsOf = async () => ({
      SERVER_LOCATION: (await bucketPlace()).toLowerCase(),
      ...(collection && { COLLECTION: collection }),
    });
    if (own) {
      await own.start({
        image: imageOf(image),
        size: inNumbers(size),
        settings: settingsOf({ ...config.vars, ...secrets }),
      });
      driver = "http://here";
      reach = own.worker({ ...keys, ...(await varsOf()) });
      return;
    }
    await writeFile(join(dir, "secrets.json"), JSON.stringify(secrets), { mode: 0o600 });
    deployServer();
    const bindings = {
      name: DRIVER,
      main: join(import.meta.dirname, "src/index.ts"),
      compatibility_date: config.compatibility_date,
      workers_dev: true,
      ...(CALLER_BESIDE[values.region ?? ""] && {
        placement: { region: CALLER_BESIDE[values.region ?? ""] },
      }),
      vars: await varsOf(),
      services: [{ binding: "API", service: SERVER }],
      durable_objects: {
        bindings: [
          { name: "GROVEINDEX_SERVER", class_name: "GroveIndexServer", script_name: SERVER },
          { name: "GROVEINDEX_ROUTER", class_name: "GroveIndexRouter", script_name: SERVER },
        ],
      },
    };
    await writeFile(join(dir, "driver.json"), JSON.stringify(bindings));
    await writeFile(join(dir, "driver-secrets.json"), JSON.stringify(keys), { mode: 0o600 });
    const printed = wrangler([
      ...["deploy", "--config", "driver.json"],
      ...["--secrets-file", "driver-secrets.json"],
    ]);
    driver = /https:\/\/\S+\.workers\.dev/.exec(printed)?.[0] ?? "";
    if (!driver) throw new Error("The account has no workers.dev subdomain.");
    follow();
  }

  /** Deploys the server as it is with these variables over the ones before, while others go on. */
  async function update(vars: Record<string, unknown>, image?: string) {
    const config = JSON.parse(await readFile(join(dir, "wrangler.jsonc"), "utf8"));
    Object.assign(config.vars, vars);
    await writeFile(join(dir, "wrangler.jsonc"), JSON.stringify(config));
    if (image) await appendFile(join(dir, "Dockerfile"), `LABEL bench=${image}\n`);
    await new Promise<void>((resolve, reject) => {
      const args = ["deploy.ts", "--secrets-file", "secrets.json"];
      execFile(process.execPath, args, { cwd: dir }, (error, stdout, stderr) => {
        if (!error) return resolve();
        reject(new Error(redacted(`The deploy failed:\n${stdout}\n${stderr}`)));
      });
    });
  }

  /** The caller answers a little after its first deploy, and a new size replaces the old container. */
  async function ready(bytes = 0) {
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await call("/warm");
      } catch (error) {
        if (attempt === 1 || attempt % 5 === 0) console.log(`Not ready yet. ${error}`);
        if (givenUp(attempt, Date.now() - start, bytes)) throw error;
        await sleep(15_000);
      }
    }
  }

  /** The searches one call makes: a slow server must answer them within the call's five minutes. */
  const BATCH = 20;
  /** Enough for a 95% that is not the slowest one. */
  const PUTS = 40;

  async function timed(
    kind: "words" | "like",
    o: { skip?: number; count?: number; batch?: number; warmed?: () => Promise<unknown> } = {},
  ): Promise<Timings & { colo?: string }> {
    const { skip = 0, batch = BATCH } = o;
    const { last, ...times } = await warmTimes({
      queries: queries(kind, skip + (o.count ?? count) + batch, lines).slice(skip),
      batch,
      find: (some) =>
        call<Timings & { colo?: string }>("/find", {
          queries: some,
          concurrency: CONCURRENCY,
          retries: 0,
        }),
      ...(o.warmed && { warmed: o.warmed }),
    });
    const result = { ...times, ...(last?.colo && { colo: last.colo }) };
    if (result.errors.length > 0 || result.hits.some((hits) => hits === 0)) {
      const why = await call<string>("/failures").catch(String);
      throw new Error(
        redacted(`${kind}: ${result.errors[0] ?? "a search found nothing"}\nIts log: ${why}`),
      );
    }
    return result;
  }

  /** Where a search's time goes, with several at once and alone. */
  async function explain(kind: "words" | "like", image: Image, size: string) {
    const measured = async (concurrency: number) => {
      const before = await call<string>("/metrics");
      const { ms, errors } = await call<Timings>("/find", {
        queries: queries(kind, count + 4 * BATCH, lines).slice(
          concurrency === 1 ? -BATCH : -2 * BATCH,
          concurrency === 1 ? undefined : -BATCH,
        ),
        concurrency,
        retries: 0,
      });
      if (errors[0] !== undefined) throw new Error(errors[0]);
      const spent = perSearch(before, await call<string>("/metrics"), SPACES[image]);
      return { concurrency, p50: percentile(ms, 50), spent };
    };
    const together = await measured(CONCURRENCY);
    const alone = await measured(1);
    for (const line of explanation(`${image} | \`${size}\` | ${kind}`, { alone, together }))
      explained(line);
  }

  /** Puts a note and waits until a search finds it. `told` gets the put first, also one that failed. */
  async function add(id: string, told?: (save: Save) => void): Promise<Added> {
    const asked = Date.now();
    const one = await call<Added | FailedAdd>("/add", { id }).catch((error) => {
      // The Worker itself did not answer, so only this clock says when.
      const at = Date.now();
      told?.({ what: "Put with no answer of its Worker", at, ms: at - asked, failed: true });
      throw error;
    });
    const failed = "error" in one && !one.saved;
    const { began, put: ms, timing } = one;
    // By the Worker's clock: a call that had to be made again began long before its put.
    told?.({ what: `Put (${timing})`, at: began + ms, ms, ...(failed && { failed }) });
    if ("error" in one) throw new Error(redacted(`/add: ${one.error}`));
    return one;
  }

  /** Searches by words again, with other words, while one note after the other is put. */
  async function whileAdding(image: Image, size: string) {
    let searching = true;
    const ids: string[] = [];
    const added: Added[] = [];
    const saves: Save[] = [];
    const adding = (async () => {
      while (searching) {
        const id = `bench-added-${ids.length}`;
        ids.push(id);
        added.push(await add(id, (save) => saves.push(save)));
      }
    })();
    try {
      // The puts end early only when one fails.
      const ms: number[] = [];
      while (added.length <= PUTS) {
        const found = await Promise.race([
          timed("words", { skip: count + 4 * BATCH }),
          adding.then((): never => {
            throw new Error("The puts ended before the searches.");
          }),
        ]);
        ms.push(...found.ms);
      }
      searching = false;
      await adding;
      // The first comes after a pause, as most saves do.
      const [first, ...rest] = added as [Added, ...Added[]];
      const cells = [ms, rest.map((a) => a.put), rest.map((a) => a.found)].flatMap((times) =>
        [50, 95, 100].map((p) => `${percentile(times, p)} ms`),
      );
      adds.push(
        `| ${image} | \`${size}\` | ${cells.join(" | ")} | ${rest.length} | ${first.put} ms |`,
      );
      console.log(adds.at(-1));
      const timings = added.map(({ timing }) => timing);
      puts.push(
        `Longest commit of the documents table in ${added.length} puts at ${documents} documents on \`${size}\` (${image}): ${longest(timings, "documents")} ms. Longest wait for the copy in the bucket: ${longest(timings, "copy")} ms.`,
      );
      for (const { put, timing } of added.toSorted((a, b) => b.put - a.put))
        console.log(`Put in ${put} ms: ${timing}`);
      await saySlow(saves, "puts");
    } catch (error) {
      // The put under way is told too.
      searching = false;
      await adding.catch(() => {});
      await saySlow(saves, "puts");
      throw error;
    } finally {
      searching = false;
      if (ids.length) await call("/remove", { ids });
    }
  }

  /** Times each kind of lookup, `CONCURRENCY` at a time and one at a time, and checks its answers. */
  async function lookUp(image: Image, size: string, kinds: Lookup[]) {
    for (const { name, reads, wrong } of kinds) {
      const cells: number[] = [];
      for (const concurrency of [CONCURRENCY, 1]) {
        const ms: number[] = [];
        // The second round asks fewer, and nothing that the first asked.
        const [from, to] = concurrency === 1 ? [count - BATCH, count] : [0, count - BATCH];
        for (let at = from; at < to; at += BATCH) {
          const answer = await call<Timings & { ids: string[][] }>("/read", {
            reads: reads.slice(at, Math.min(at + BATCH, to)),
            concurrency,
          });
          const problem =
            answer.errors[0] ?? answer.ids.map((ids, i) => wrong(ids, at + i)).find((one) => one);
          if (problem !== undefined) throw new Error(redacted(`${name}: ${problem}`));
          ms.push(...answer.ms);
        }
        cells.push(...(concurrency === 1 ? [50] : [50, 95, 100]).map((p) => percentile(ms, p)));
      }
      looked.push(`| ${image} | \`${size}\` | ${documents} | ${name} | ${cells.join(" | ")} |`);
      console.log(looked.at(-1));
    }
  }

  /** Puts notes one after the other, and times searches at each number of data files that results. */
  async function whileFilesGrow(image: Image, size: string) {
    const ids = Array.from({ length: values.short ? 20 : 200 }, (_, i) => `bench-file-${i}`);
    const asked = queries("words", ids.length * 2, lines);
    const times = new Map<number, number[]>();
    const saves: Save[] = [];
    let again = 0;
    try {
      for (const [i, id] of ids.entries()) {
        // A put may be sent again, as its caller would. The failed one is told below.
        for (let tries = 1; ; tries++) {
          try {
            await add(id, (save) => saves.push(save));
            break;
          } catch (error) {
            if (tries === 3 || !`${error}`.includes("/add: unavailable")) throw error;
            again++;
            console.log(redacted(`Put ${i + 1} of ${ids.length}: ${error}`));
          }
        }
        if (i % 5 !== 4) continue;
        const files = /^holds (\d+) .*documents_/m.exec(await call<string>("/files"))?.[1];
        if (!files) throw new Error("The server does not say how many files its table has.");
        const { ms, errors } = await call<Timings>("/find", {
          queries: asked.slice((i - 4) * 2, (i + 1) * 2),
          concurrency: 1,
          retries: 0,
        });
        if (errors[0] !== undefined) throw new Error(errors[0]);
        const tens = Math.floor(Number(files) / 10) * 10;
        times.set(tens, [...(times.get(tens) ?? []), ...ms]);
      }
    } finally {
      await saySlow(saves, "puts one after the other");
      console.log(`Puts sent again after \`unavailable\` on \`${size}\` (${image}): ${again}.`);
      await call("/remove", { ids });
    }
    for (const [files, ms] of [...times].sort(([a], [b]) => a - b)) {
      const cells = [50, 95, 100].map((p) => percentile(ms, p));
      grown.push(
        `| ${image} | \`${size}\` | ${documents} | ${files} to ${files + 9} | ${cells.join(" | ")} | ${ms.length} |`,
      );
      console.log(grown.at(-1));
    }
  }

  /** The line of what ran beside the last ones comes once that is over. */
  async function saySlow(saves: Save[], kind: string) {
    const say = (line: string) => console.log(redacted(line));
    await still(() => call<string>("/metrics"), 2_000, 5 * 60_000).catch((error) =>
      say(`The server's work was not waited for: ${error}`),
    );
    say(`The slowest ${kind}, and what the server's log says ran beside each:`);
    await saySlowest(saves, () => call<string>("/work"), say);
  }

  /** Changes a field of 1% of the documents each minute. */
  async function whileChanging(image: Image, size: string, indexBytes: number) {
    const client = new GroveIndexClient({
      url: driver,
      key: writer.secret,
      fetch: watched(through),
    });
    const ids = Array.from({ length: documents }, (_, n) => idOf(n));
    let working = true;
    // Of the server itself: its whole disk, the image included, and the index folder on it.
    const disk = { size: 0, before: 0, most: 0, folder: 0, folderMost: 0 };
    const look = async () => {
      const said = await call<string>("/machine");
      const [, size, free, folder] =
        /disk (\d+) MiB, free (\d+) MiB, index (\d+) MiB/.exec(said)?.map(Number) ?? [];
      if (size === undefined || free === undefined || folder === undefined)
        throw new Error(`The server says nothing of its disk: ${said}`);
      disk.size = size;
      disk.before ||= size - free;
      disk.folder ||= folder;
      disk.most = Math.max(disk.most, size - free);
      disk.folderMost = Math.max(disk.folderMost, folder);
      const pressure = said.split(", ").filter((s) => /^(cpu|io) pressure /.test(s));
      console.log(
        [
          `Disk: ${size - free} of ${size} MiB used, the index folder ${folder} MiB`,
          ...pressure,
        ].join(", "),
      );
    };
    await look();
    const looking = (async () => {
      while (working) {
        await sleep(5_000);
        await look().catch((error) => console.log(redacted(`${error}`)));
      }
    })();
    const minutes = Number(values.changes) || (values.short ? 1 : 10);
    const saves: Save[] = [];
    const { answered, visible, again } = await changing({ client }, ids, "part", minutes, (save) =>
      saves.push(save),
    ).finally(async () => {
      working = false;
      await looking;
      await saySlow(saves, "patches");
      disks.push(diskRow(image, size, documents, indexBytes, disk));
      console.log(disks.at(-1));
    });
    // The longest too: a save can wait for an upkeep that writes a whole table.
    const cells = [answered, visible].flatMap((times) =>
      [50, 95, 100].map((p) => `${percentile(times, p)} ms`),
    );
    console.log(`Patches sent again after \`unavailable\` on \`${size}\` (${image}): ${again}.`);
    changes.push(
      `| ${image} | \`${size}\` | ${documents} | ${cells.join(" | ")} | ${visible.length} |`,
    );
    console.log(changes.at(-1));
  }

  /** How long the server's own requests to the bucket are counted without a search. */
  const REST_MS = values.short ? 5_000 : 30_000;
  /** Times a kind of search and writes down the requests and the memory it took. */
  async function asked(
    kind: "words" | "like",
    image: Image,
    size: string,
    server: "indexed" | "flat",
  ) {
    // Fewer that compare every vector, as each reads all of them.
    const fewer = server === "flat" && { count: values.short ? 8 : 40, batch: CONCURRENCY };
    const { timings, cells } = await withRequests({
      metrics: () => call<string>("/metrics"),
      restMs: REST_MS,
      search: (warmed) => timed(kind, { ...fewer, warmed }),
    });
    requests.push(
      `| ${image} | \`${size}\` | ${documents} | ${kind} | ${server === "flat" ? "every one" : "by the index"} | ${cells.join(" | ")} |`,
    );
    console.log(requests.at(-1));
    return timings;
  }

  /** The same searches by a server that compares every vector. */
  async function searchFlat(image: Image, size: string) {
    const cells: string[] = [];
    for (const kind of image === "full" ? (["words", "like"] as const) : (["words"] as const))
      try {
        const { ms } = await asked(kind, image, size, "flat");
        cells.push(...[50, 95].map((p) => `${percentile(ms, p)} ms`));
      } catch (error) {
        // A search that takes too long is a result too, and must not end the run.
        console.error(redacted(`Flat ${kind} on ${size}: ${error}`));
        cells.push("failed", "failed");
      }
    if (image === "slim") cells.push("none", "none");
    flat.push(`| ${image} | \`${size}\` | ${documents} | ${cells.join(" | ")} |`);
    console.log(flat.at(-1));
  }

  const flat = [
    "",
    "The same searches, end to end, by a server that compares every vector in place of using its vector indexes (`GROVEINDEX_EXACT_VECTORS`).",
    "",
    "| Image | Size | Documents | Words p50 | Words p95 | `like` p50 | `like` p95 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  const requests = [
    "",
    "Requests that the server sent to the bucket for each warm search, by kind. In brackets how many that were in all, and how many it sends in the same time without a search. The searches that warm it are not counted. The memory is the server's right after them, in MB.",
    "",
    "| Image | Size | Documents | Search | Vectors compared | Searches | Requests for each search | Memory |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const looked = [
    "",
    "Lookups and narrowed searches, in milliseconds from the call to the answer.",
    "",
    `| Image | Size | Documents | What is asked | p50, ${CONCURRENCY} at a time | p95 | Longest | p50, one at a time |`,
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const grown = [
    "",
    "Searches by words, one at a time, by the number of data files that the documents table had. Notes put one after the other add files, and the upkeep merges them.",
    "",
    "| Image | Size | Documents | Files | p50 | p95 | Longest | Searches |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const disks = [
    "",
    "The server's disk while the field changed, in MiB, asked of it every 5 seconds. What is used includes the image. `Index` is the copy in the bucket before the size's first server, and `Multiple` is the index folder at most, divided by it.",
    "",
    "| Image | Size | Documents | Disk | Used before | Used at most | Index | Index folder before | Index folder at most | Multiple |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const changes = [
    "",
    "A field of 1% of the documents changed each minute, in ten patches. `Visible` counts from the start of a patch to the first search with a filter that finds all of it.",
    "",
    "| Image | Size | Documents | Answered p50 | Answered p95 | Answered longest | Visible p50 | Visible p95 | Visible longest | Patches |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const restarts = [
    "",
    "The server's process killed once, with an empty disk after it. `Processor` is what the new process had used by its first save. `Written again` is what came to the bucket's tables in the five minutes after that.",
    "",
    "| Image | Size | Documents | Index | First search | First save | Processor | Written again |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  /** Kills the server, and times what comes after. The one note it saves stays: to remove it would rewrite files under the searches. */
  async function whenKilled(image: Image, size: string, objects: ReturnType<typeof bucketAt>) {
    const cells = await restarted({
      client: new GroveIndexClient({ url: driver, key: writer.secret, retries: 0, fetch: through }),
      kill: () => call("/kill"),
      files: () => objects.list(),
      metrics: () => call<string>("/metrics"),
      listMs: values.short ? 30_000 : 5 * 60_000,
    });
    restarts.push(`| ${image} | \`${size}\` | ${documents} | ${cells.join(" | ")} |`);
    console.log(restarts.at(-1));
  }

  const wakes = [
    "",
    "The server stopped, and started again with an empty disk. `Cold` counts from the stop to the answer of the first search by words. `Ready` counts from the stop until `warm` has returned and `/readyz` answers 200, and `next search` is the one right after that. `Warm search` is from the first table.",
    "",
    "| Image | Size | Documents | Cold p50 | Cold worst | Ready p50 | Ready worst | Next search p50 | Next search worst | Warm search p50 | Wakes of each |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  /** Stops the server again and again, and times its first search, cold and after `warm`. */
  async function whenStopped(image: Image, size: string, bytes: number, warmMs?: number) {
    const asked = queries("words", 1, lines);
    const { cold, ready, next } = await woken({
      wakes: values.short ? 1 : 5,
      limitMs: startMs(bytes),
      kill: () => call("/kill"),
      find: async () => {
        const { ms, hits, errors } = await call<Timings>("/find", {
          queries: asked,
          concurrency: 1,
          retries: 0,
        });
        if (errors[0] !== undefined) throw new Error(errors[0]);
        if (!hits[0]) throw new Error("The first search found nothing.");
        return ms[0]!;
      },
      warm: () => call("/warm"),
      age: async () => Number(/server up (\d+) s/.exec(await call<string>("/machine"))?.[1]),
    });
    const cells = [cold, ready, next].flatMap((times) =>
      [50, 100].map((p) => `${percentile(times, p)} ms`),
    );
    wakes.push(
      `| ${image} | \`${size}\` | ${documents} | ${cells.join(" | ")} | ${warmMs === undefined ? "" : `${warmMs} ms`} | ${cold.length} |`,
    );
    console.log(wakes.at(-1));
  }

  const adds = [
    "",
    "Searches by words while notes are put one after the other. `Found` counts from the put to the first search that finds the note. `First put` comes after a pause and is not in the others.",
    "",
    "| Image | Size | Words p50 | Words p95 | Words longest | Put p50 | Put p95 | Put longest | Found p50 | Found p95 | Found longest | Puts | First put |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  const placed = [
    "",
    "Times compare only between servers that are about as far from their bucket.",
    "",
    "| Image | Size | Container | Bucket |",
    "| --- | --- | --- | --- |",
  ];
  const rows: Row[] = [];
  const puts: string[] = [];
  const details = [
    "",
    "Mean milliseconds per search. Models and stages can overlap. `Processor` is what the server's process used, and `Waiting` what a search took longer in the server than one alone.",
    "",
    `| Image | Size | Search | At once | Caller p50 | By model | ${STAGES.join(" | ")} | Server | Processor | Waiting |`,
    `|${" --- |".repeat(STAGES.length + 9)}`,
  ];
  /** Printed at once too: a later size that fails must not take it along. */
  const explained = (line: string) => {
    details.push(line);
    console.log(line);
  };
  if (values.out) writeFileSync(values.out, "");
  /** Written at once: a run that is stopped keeps the rows it had. */
  const say = (line: string) => {
    if (values.out) appendFileSync(values.out, `${line}\n`);
    console.log(line);
  };
  const table = [
    "| Image | Size | Words p50 | Words p95 | `like` p50 | `like` p95 | Caller |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  ];
  /** Every table that has rows, and the sentences for docs/bench.md. */
  const report = () => [
    ...filled(table),
    "",
    ...images.flatMap((image) =>
      rows.some((row) => row.image === image)
        ? [...named(rows, image), ...verdicts(rows, image, documents)]
        : [],
    ),
    ...puts,
    ...[requests, flat].flatMap(filled),
    ...nearest,
    ...indexed,
    ...[placed, details, looked, adds, grown, changes, disks, restarts, wakes].flatMap(filled),
  ];
  /** Writes the report as far as it is: a run that is stopped keeps what it has measured. */
  const save = () => {
    if (values.out) writeFileSync(values.out, `${report().join("\n")}\n`);
  };
  /** The region the bucket is in. It must be the one the container is asked for in. */
  async function bucketPlace(): Promise<string> {
    const answer = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const { result } = (await answer.json()) as { result?: { location?: string } };
    const place = result?.location?.toUpperCase() ?? "unknown";
    // The always-on check's server follows its bucket, wherever Cloudflare made it.
    if (values.region && !Number(values.awake) && place !== values.region)
      throw new Error(`The bucket's region is ${place}, and the container's ${values.region}.`);
    return place;
  }

  /** Where Cloudflare runs the container and keeps the bucket: a long way between them costs time. */
  async function place(image: Image, size: string) {
    if (own) {
      placed.push(`| ${image} | \`${size}\` | this machine | ${await bucketPlace()} |`);
      return;
    }
    const listed = wrangler(["containers", "list", "--per-page", "100", "--json"]);
    const all: { id: string; name: string }[] = JSON.parse(listed.slice(listed.indexOf("[")));
    const id = all.find((c) => c.name.startsWith(SERVER))?.id;
    const instances = id ? wrangler(["containers", "instances", id, "--json"]) : "";
    const at = [...instances.matchAll(/"location":\s*"([^"]+)"/g)].map((m) => m[1]);
    const line = `| ${image} | \`${size}\` | ${at.join(", ") || "unknown"} | ${await bucketPlace()} |`;
    placed.push(line);
    console.log(line);
  }

  /** Reaches the server through the caller's Worker. */
  const through: typeof fetch = (input, init) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    headers.set("x-authorization", headers.get("authorization") ?? "");
    headers.set("authorization", `Bearer ${benchKey}`);
    return reach(`${driver}${THROUGH}${url.pathname}${url.search}`, { ...init, headers });
  };

  /** Reads a download of the published copy of the server's index. */
  async function copied<T>(read: (folder: string) => Promise<T>): Promise<T> {
    const folder = join(dir, "copied");
    const from = copyBucket({
      uri: `s3://${bucket}/${PREFIX}`,
      options: { endpoint: required("BENCH_REMOTE_ENDPOINT"), region: "auto" },
      credentialsEnv: {
        accessKeyId: "AWS_ACCESS_KEY_ID",
        secretAccessKey: "AWS_SECRET_ACCESS_KEY",
      },
    });
    try {
      await restore(from, folder, { format: FOLDER_FORMAT_VERSION });
      return await read(folder);
    } finally {
      from.close();
      await rm(folder, { recursive: true, force: true });
    }
  }

  /**
   * Compares searches with every vector in the copy: of the slim image's one space, and of the full
   * image's texts, its pictures and its sounds, each in the space that ranks them.
   */
  async function compare(image: Image, parts: ("quality" | "indexes")[]) {
    if (!parts.includes("quality"))
      return copied(async (folder) => {
        await compareIndexes(image, folder);
      });
    const models = join(dir, "models");
    const install = (manifest: ModelManifest) => setupModel({ modelsDir: models, manifest });
    const asked: (Pick<Quality, "embed" | "space" | "media"> & { kind?: "image" | "audio" })[] = [];
    const text = image === "slim" ? BGE_MANIFEST : TEXT_MANIFEST;
    await install(text);
    const model = await loadTextModel(models, text);
    const embed = async (words: string) => (await model.embedQueries([words]))[0]!;
    if (image === "slim") asked.push({ embed });
    else {
      await install(MODEL_MANIFEST);
      await install(CLAP_MANIFEST);
      const pictures = await loadSiglip2(models);
      const sounds = await loadClap(models);
      asked.push(
        { embed, space: model.id },
        {
          embed: async (words) => (await pictures.embedTexts([words]))[0]!,
          space: pictures.id,
          media: "pictures",
          kind: "image",
        },
        {
          embed: async (words) => (await sounds.embedTexts([words]))[0]!,
          space: sounds.id,
          media: "sounds",
          kind: "audio",
        },
      );
    }
    const find: Quality["find"] = async (query, filter) => {
      const key = await mintToken({
        privateKey: signing.secret,
        keyId: signing.entry.keyId,
        expiresAt: Math.floor(Date.now() / 1000) + 240,
        ...(filter.length && { filter }),
      });
      return new GroveIndexClient({ url: driver, key, fetch: through }).find(query);
    };
    nearest.push("", `Of the ${image} image's collection:`, "");
    await copied(async (folder) => {
      for (const { kind, ...one } of asked) {
        const vectors = vectorsOf(folder, "default", { ...one, ...(kind && { kind }) });
        nearest.push(await quality({ ...one, vectors, find, lines, log: (l) => nearest.push(l) }));
        console.log(nearest.at(-1));
      }
      save();
      if (!parts.includes("indexes")) return;
      // Last, as it drops and builds the indexes of this download.
      await compareIndexes(image, folder);
    });
  }

  async function compareIndexes(image: Image, folder: string) {
    const found = await indexes(folder, { documents });
    indexed.push("", `Of the ${image} image's collection:`, "", ...found);
  }

  /** What the indexes save and cost, measured on the machine of this process. */
  const indexed: string[] = [];
  /** How many of the nearest documents the searches find. */
  const nearest: string[] = [];

  /** Writes down what a damaged index's folder and its copy hold, before both are removed. */
  async function keepFiles(copy: ReturnType<typeof bucketAt>) {
    const failed = (error: unknown) => `Not listed: ${error}`;
    const folder = await call<string>("/files").catch(failed);
    const failures = await call<string>("/failures").catch(failed);
    const objects = await copy.list().catch(failed);
    for (const line of folder.split("\n").filter((line) => /^(newest|missing|Not)/.test(line)))
      say(redacted(line));
    if (!values.out) return;
    const listed =
      typeof objects === "string" ? objects : objects.map((o) => `${o.bytes} ${o.path}`).join("\n");
    const all = `${failures}\n\nThe folder:\n${folder}\n\nThe copy:\n${listed}\n`;
    writeFileSync(join(dirname(values.out), "files.txt"), redacted(all));
  }

  /** Checks and a long run against the deployed server, on an index of their own that is removed after. */
  async function prove(size: string, image: Image) {
    const objects = bucketAt(PREFIX);
    // The always-on check's bucket is made by its deploy.
    if (!Number(values.awake)) await objects.empty();
    await deploy(image, size);
    try {
      if (Number(values.awake)) await started(() => call<State>("/state"), say);
      await ready();
      const client = new GroveIndexClient({
        url: driver,
        key: writer.secret,
        ...(Number(values.awake) && { retries: 0 }),
        fetch: watched(through),
      });
      if (Number(values.awake)) {
        await awake(
          {
            client,
            kill: () => call("/kill"),
            state: () => call<State>("/state"),
            slot: (slot) => call<State>("/slot", { slot }),
            route: () => call<Route>("/route"),
            lose: () => call("/lose"),
            machine: () => call<string>("/machine"),
            ready,
            update,
            bucket: await bucketPlace(),
            log: say,
          },
          Number(values.awake),
          inNumbers(size),
        );
        return;
      }
      let slow: string | undefined;
      if (Number(values.load)) {
        const notes = Number(values.load);
        say(await loaded({ client, metrics: () => call<string>("/metrics"), log: say }));
        const { line, tookMs } = await load(
          client,
          notes,
          (line) => console.log(redacted(line)),
          () => call<string>("/machine"),
          { metrics: () => call<string>("/metrics"), work: () => call<string>("/work") },
        );
        say(line);
        slow = tooSlow({ documents: notes, size, image }, tookMs);
      }
      if (values.proof) {
        const deployed = {
          client,
          kill: async () => {
            await call("/kill");
          },
          damage: () => call<string>("/damage"),
          names: async () => (await objects.list()).map(({ path }) => path),
          read: objects.read,
          vectors: (id: string) =>
            copied(async (dir) => {
              const all: Float32Array[] = [];
              for await (const { vector } of vectorsOf(dir, "default", { id })) all.push(vector);
              return all;
            }),
          metrics: () => call<string>("/metrics"),
          knock: async (path: string, key?: string) => {
            const answer = await fetch(`${driver}${THROUGH}${path}`, {
              headers: {
                authorization: `Bearer ${benchKey}`,
                ...(key !== undefined && { "x-authorization": `Bearer ${key}` }),
              },
            });
            const { error } = (await answer.json()) as { error?: { code: string } };
            return { status: answer.status, ...(error && { code: error.code }) };
          },
          log: say,
        };
        // The kills come first: only a new index is built by a small write.
        for (const check of [
          () => killed(deployed, values.short ? 1 : 5),
          () => loaded(deployed, values.short ? 20 : 100),
          () => removal(deployed),
          () => filtered(deployed, values.short ? 2 : 15),
          () => guarded(deployed),
          () => repaired(deployed),
        ])
          say(await check());
      }
      if (Number(values.soak)) {
        const samples = await soak({
          client,
          metrics: () => call<string>("/metrics"),
          stored: async () => counted(await objects.list()),
          stolen: async () => Number(/stolen (\d+) s/.exec(await call<string>("/machine"))?.[1]),
          minutes: Number(values.soak),
          documents,
          log: say,
        });
        for (const line of verdict(samples)) say(line);
      }
      await place(image, size);
      for (const line of placed) say(line);
      // Last, so that the rows also say where it ran.
      if (slow) say(slow);
      if (slow) throw new Error(slow);
    } catch (error) {
      if ((error as { code?: unknown }).code === "store_corrupt") await keepFiles(objects);
      throw error;
    } finally {
      await removeAll();
      await objects.empty();
    }
  }

  const OPTIONS: Record<Server, Parameters<typeof deploy>[2]> = {
    flat: { exact: true },
    indexed: {},
    beside: { collection: BESIDE },
  };
  /** How each part is measured for an image. Each saves the report. */
  function workOf(kind: Image, objects: ReturnType<typeof bucketAt>): Work {
    let bytes = 0;
    let warmMs: number | undefined;
    return {
      async copy() {
        // Taken once the size before is gone, as its server wrote to it.
        if (driver) await removeAll(true);
        await objects.empty();
        if (!(await objects.fill(prefixOf(kind, documents))))
          throw new Error(`The ${kind} image's collection is not in the bucket: run build.ts.`);
        bytes = (await objects.list()).reduce((sum, object) => sum + object.bytes, 0);
      },
      async deploy(size, server) {
        if (driver) await removeAll(true);
        await deploy(kind, size, OPTIONS[server]);
      },
      ready: () => ready(bytes),
      never(size, server, error) {
        console.error(
          redacted(`${SERVERS[server]}, ${kind} image on ${size}, was never ready. ${error}`),
        );
        table.push(`| ${kind} | \`${size}\` | never ready: ${SERVERS[server]} | | | | |`);
        save();
      },
      async flat(size) {
        await searchFlat(kind, size);
        save();
      },
      async searches(size) {
        console.log(`The ${kind} image on ${size}: ${await call<string>("/machine")}`);
        const words = await asked("words", kind, size, "indexed");
        // The slim image's hosted embedder takes words alone.
        const like = kind === "full" ? await asked("like", kind, size, "indexed") : undefined;
        const [w50, w95] = [50, 95].map((p) => percentile(words.ms, p)) as [number, number];
        const [l50, l95] = [50, 95].map((p) => like && percentile(like.ms, p));
        warmMs = w50;
        rows.push({ image: kind, size, words: w95, ...(l95 !== undefined && { like: l95 }) });
        table.push(
          `| ${kind} | \`${size}\` | ${w50} ms | ${w95} ms | ${like ? `${l50} ms` : "none"} | ${like ? `${l95} ms` : "none"} | ${own ? "this machine" : (caller ?? words.colo ?? "")} |`,
        );
        console.log(table.at(-1));
        await place(kind, size);
        save();
        await explain("words", kind, size);
        if (like) await explain("like", kind, size);
        save();
      },
      async compare(parts) {
        await compare(kind, parts);
        save();
      },
      async lookups(size) {
        // The slim image has no model for pictures, so its index has no vector of one to start from.
        const kinds = lookups(documents, count, lines);
        await lookUp(
          kind,
          size,
          kind === "full" ? kinds : kinds.filter(({ name }) => !name.startsWith("`like`")),
        );
        save();
      },
      async starts(size, smallest) {
        // A kill waits until no removal is open.
        await erased(
          new GroveIndexClient({ url: driver, key: writer.secret, fetch: watched(through) }),
        );
        await whenKilled(kind, size, objects);
        save();
        // On the smallest size that runs the image, and on the one that the ceiling names.
        if (smallest || interactive(rows, kind) === size)
          await whenStopped(kind, size, bytes, warmMs);
        save();
      },
      async writes(size, smallest) {
        if (smallest) {
          const done = Object.entries(await call<Record<string, string>>("/put"));
          const line = `Put into the ${kind} image: ${done.map((entry) => entry.join(" ")).join(", ")}`;
          puts.push(line);
          console.log(line);
        }
        for (const work of [whileAdding, whileFilesGrow, whileChanging]) {
          await work(kind, size, bytes);
          save();
        }
      },
      async end(size) {
        console.log(`At the end: ${await call<string>("/machine")}`);
        if (!measures.has("searches")) await place(kind, size);
        const metrics = await call<string>("/metrics");
        const held = Number(/^process_resident_memory_bytes (\S+)$/m.exec(metrics)?.[1]);
        puts.push(
          `Memory of the server on \`${size}\` (${kind}) at the end: ${Math.round(held / 1e6)} MB.`,
        );
        // A request sent again makes its search slow, so the times above are read with this count.
        const again = /^groveindex_embed_retries_total (\d+)$/m.exec(metrics);
        puts.push(`Embedding requests sent again on \`${size}\` (${kind}): ${again?.[1]}.`);
        save();
      },
      async beside(size) {
        await lookUp(kind, size, [besideLookup(documents, count, lines)]);
        save();
      },
    };
  }

  let copy: ReturnType<typeof bucketAt> | undefined;
  try {
    if (!Number(values.awake)) await bucketPlace();
    await writeFile(
      join(dir, "Dockerfile"),
      `FROM ${imageOf("full")} AS full\nFROM ${imageOf("slim")} AS slim\nFROM full\n`,
    );
    if (Number(values.awake)) return await prove(values.size, "full");
    if (values.proof || Number(values.soak) || Number(values.load))
      return await prove(values.size, images[0]!);
    copy = bucketAt(PREFIX);
    const objects = copy;
    const lacking = await measureImages(images, (kind) =>
      measureSizes(sizesOf(kind), measures, workOf(kind, objects)),
    );
    for (const line of report()) console.log(line);
    if (lacking.length) throw new Error(`With ${documents} documents: ${lacking.join(" ")}`);
  } finally {
    await removeAll();
    await copy?.empty();
    await removeBucket();
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();
