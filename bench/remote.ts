/**
 * The remote-store round trip: the labelled library's index is written to an object-store bucket
 * under a fresh prefix, rebuilt there, then read back by a fresh read-only index, and every search
 * must return the same ids in the same order as the local index.
 *
 * `node bench/remote.ts [--fixture] [--keep] [--models dir] [--images dir]`. The bucket comes from
 * `BENCH_REMOTE_BUCKET` (a bucket name, or a `file://` folder for an offline run),
 * `BENCH_REMOTE_ENDPOINT` (required for a bucket name), `BENCH_REMOTE_REGION` (default "auto"),
 * `BENCH_REMOTE_PREFIX` (optional: the prefix to write under, default a fresh one), and the keys
 * from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, which are never printed.
 * Once compared, the run drops every table it wrote under its prefix (and, for a `file://` folder,
 * removes the prefix's folder), whether it passed or not; `--keep` leaves them for a look.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type CollectionInfo,
  type FindQuery,
  type Index,
  listCollections,
  openIndex,
  openStore,
  pinnedDownload,
  type Store,
  type StoreSpec,
  setupModel,
  syncSource,
} from "../src/index.ts";
import type { Embedder } from "../src/embedder.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { BENCH_FIELDS, benchTree, openBench } from "./bench.ts";
import { ScriptedVision, writeCardTexts } from "./card-text.ts";
import { fetchImages, type ImageSource } from "./fetch.ts";
import { buildFixtureManifest, fixtureSource } from "./fixture.ts";
import { checkManifest, type Manifest, readManifest } from "./manifest.ts";

const BUCKET_NAME = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** Path segments of letters, digits, `.`, `_` and `-`, joined by `/`; none empty, `.` or `..`. */
const PREFIX = /^(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.{1,2}(?:\/|$))[A-Za-z0-9._-]+)*$/;

/** Where the remote index lives: a bucket name with its endpoint, or a `file://` folder. */
export interface RemoteTarget {
  bucket: string;
  endpoint?: string;
  region?: string;
  /** The prefix the run writes under; a fresh one (freshPrefix) when unset. */
  prefix?: string;
  env: Record<string, string | undefined>;
}

/** Reads the target from the environment, naming the missing variable when one is. */
export function targetFromEnv(env: Record<string, string | undefined>): RemoteTarget {
  const bucket = env.BENCH_REMOTE_BUCKET;
  if (!bucket) throw new Error("Set BENCH_REMOTE_BUCKET to a bucket name or a file:// folder");
  const prefix = env.BENCH_REMOTE_PREFIX || undefined;
  if (prefix !== undefined && !PREFIX.test(prefix)) {
    throw new Error(
      "BENCH_REMOTE_PREFIX must be path segments of letters, digits, '.', '_' and '-' joined by '/'",
    );
  }
  if (bucket.startsWith("file://")) return { bucket, prefix, env };
  if (!BUCKET_NAME.test(bucket)) {
    throw new Error("BENCH_REMOTE_BUCKET is neither a bucket name nor a file:// URL");
  }
  const endpoint = env.BENCH_REMOTE_ENDPOINT;
  if (!endpoint) throw new Error("Set BENCH_REMOTE_ENDPOINT to the bucket's https endpoint");
  if (!/^https:\/\/[^/\s]+$/.test(endpoint)) {
    throw new Error("BENCH_REMOTE_ENDPOINT must be an https URL without a path");
  }
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
    if (!env[name]) throw new Error(`Set ${name}`);
  }
  return { bucket, endpoint, region: env.BENCH_REMOTE_REGION || "auto", prefix, env };
}

export function storeSpec(target: RemoteTarget, prefix: string): StoreSpec & { uri: string } {
  if (target.bucket.startsWith("file://")) {
    return { uri: pathToFileURL(join(fileURLToPath(target.bucket), prefix)).href };
  }
  return {
    uri: `s3://${target.bucket}/${prefix}`,
    options: { endpoint: target.endpoint as string, region: target.region as string },
    credentialsEnv: { accessKeyId: "AWS_ACCESS_KEY_ID", secretAccessKey: "AWS_SECRET_ACCESS_KEY" },
    env: target.env,
  };
}

export function freshPrefix(now: Date = new Date()): string {
  const time = now
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");
  return `groveindex-bench/${time}-${randomBytes(4).toString("hex")}`;
}

export interface RoundTripOptions {
  manifest: Manifest;
  source: ImageSource;
  embedder: Embedder;
  target: RemoteTarget;
  /** How many look queries to run (default 20). */
  looks?: number;
  /** Leaves the run's tables under its prefix instead of dropping them (default false). */
  keep?: boolean;
  /** Runs after the rebuild and before the read, with the remote store's location. */
  afterWrite?: (remote: { uri: string }) => Promise<void> | void;
}

export interface RoundTrip {
  prefix: string;
  searches: number;
  /** The collections `listCollections` reports under the run's prefix. */
  collections: CollectionInfo[];
  differences: string[];
}

export interface Search {
  name: string;
  query: FindQuery;
}

const errorOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Runs each search on both indexes and names every one whose hit ids differ in order. A search that
 * throws on either side is a difference, even when both sides throw the same error.
 */
export async function compareSearches(
  local: Pick<Index, "find">,
  remote: Pick<Index, "find">,
  searches: Search[],
): Promise<string[]> {
  const differences: string[] = [];
  for (const { name, query } of searches) {
    const [l, r] = await Promise.allSettled([local.find(query), remote.find(query)]);
    if (l.status === "rejected" || r.status === "rejected") {
      const side = (s: PromiseSettledResult<unknown>) =>
        s.status === "rejected" ? `threw ${errorOf(s.reason)}` : "answered";
      differences.push(`${name}: local ${side(l)}, remote ${side(r)}`);
      continue;
    }
    const local_ = l.value.hits.map((h) => h.id);
    const remote_ = r.value.hits.map((h) => h.id);
    if (local_.join() !== remote_.join()) {
      differences.push(`${name}: local [${local_.join(", ")}] remote [${remote_.join(", ")}]`);
    }
  }
  return differences;
}

/** Drops every table the run wrote under its prefix; a `file://` prefix's folder goes too. */
async function dropPrefix(store: Store, target: RemoteTarget, prefix: string): Promise<void> {
  await store.reset({ keepVectors: false });
  const spec = storeSpec(target, prefix);
  if (spec.uri.startsWith("file://")) {
    await rm(fileURLToPath(spec.uri), { recursive: true, force: true });
  }
}

/** Names what a listing of the run's prefix gets wrong: a missing or extra collection, a wrong count or embedder. */
export function collectionDifferences(
  listed: CollectionInfo[],
  collection: string,
  documents: number,
  embedder: Embedder,
): string[] {
  const found: string[] = [];
  const mine = listed.find((c) => c.name === collection);
  if (mine === undefined) {
    found.push(`collections: ${collection} is not listed`);
  } else {
    if (mine.documents !== documents) {
      found.push(
        `collections: ${collection} lists ${mine.documents} documents, local ${documents}`,
      );
    }
    if (!mine.spaces.some((s) => s.id === embedder.id && s.revision === embedder.revision)) {
      found.push(`collections: ${collection} does not name the embedder ${embedder.id}`);
    }
  }
  for (const c of listed) {
    if (c.name !== collection) found.push(`collections: unexpected collection ${c.name}`);
  }
  return found;
}

export async function remoteRoundTrip(o: RoundTripOptions): Promise<RoundTrip> {
  const bench = await openBench(o.embedder);
  const scratch = await mkdtemp(join(tmpdir(), "bench-remote-"));
  const stores: Store[] = [];
  const prefix = o.target.prefix ?? freshPrefix();
  try {
    const { manifest } = o;
    const tree = await benchTree(bench, {
      name: "library",
      images: manifest.images,
      labels: manifest.labels,
      source: o.source,
      cardText: true,
    });
    await syncSource(tree.index, tree.source);

    const spec = storeSpec(o.target, prefix);
    const open = async (): Promise<Store> => {
      const store = await openStore(spec, { embedder: o.embedder, fields: BENCH_FIELDS });
      stores.push(store);
      return store;
    };
    const common = {
      backend: "local",
      collection: tree.collection,
      embedder: o.embedder,
      fields: BENCH_FIELDS,
    } as const;
    const writer = await openIndex({
      ...common,
      dir: join(scratch, "writer-lock"),
      store: await open(),
    });
    await syncSource(writer, tree.source);
    await syncSource(writer, tree.source, { rebuild: true });
    await o.afterWrite?.({ uri: spec.uri });
    const collections = await listCollections(spec);

    const reader = await openIndex({
      ...common,
      dir: join(scratch, "reader-lock"),
      store: await open(),
      readOnly: true,
    });

    const first = manifest.labels[0];
    if (first === undefined) throw new Error("the manifest has no labels");
    const queries: Search[] = [
      ...manifest.writtenQueries.map((w) => ({
        name: `words "${w.text}"`,
        query: { words: w.text, limit: 10 },
      })),
      ...manifest.lookQueries.slice(0, o.looks ?? 20).map((id) => ({
        name: `like ${id}`,
        query: { like: { id }, limit: 10 },
      })),
      {
        name: `where category=${first.category} like ${first.image}`,
        query: { where: [`category=${first.category}`], like: { id: first.image }, limit: 10 },
      },
    ];
    const differences = await compareSearches(tree.index, reader, queries);
    const [localStatus, remoteStatus] = [await tree.index.status(), await reader.status()];
    if (localStatus.documents !== remoteStatus.documents) {
      differences.push(
        `documents: local ${localStatus.documents} remote ${remoteStatus.documents}`,
      );
    }
    differences.push(
      ...collectionDifferences(collections, tree.collection, localStatus.documents, o.embedder),
    );
    return { prefix, searches: queries.length, collections, differences };
  } finally {
    if (!o.keep && stores[0] !== undefined) {
      // A failed drop is reported, never allowed to hide the run's own result or error.
      await dropPrefix(stores[0], o.target, prefix).catch((e: unknown) =>
        console.error(`could not drop the tables under ${prefix}: ${errorOf(e)}`),
      );
    }
    for (const store of stores) (store as { close?: () => void }).close?.();
    await bench.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      fixture: { type: "boolean", default: false },
      keep: { type: "boolean", default: false },
      models: { type: "string" },
      images: { type: "string", default: join(import.meta.dirname, ".cache") },
    },
  });
  const target = targetFromEnv(process.env);
  let manifest: Manifest;
  let source: ImageSource;
  let embedder: Embedder;
  if (values.fixture) {
    manifest = buildFixtureManifest();
    source = fixtureSource();
    await writeCardTexts({ manifest, source, provider: new ScriptedVision() });
    embedder = new ScriptedEmbedder();
  } else {
    manifest = await readManifest(join(import.meta.dirname, "manifest.json"));
    const problems = checkManifest(manifest);
    if (problems.length > 0) {
      throw new Error(`the manifest is not ready:\n${problems.slice(0, 10).join("\n")}`);
    }
    source = await fetchImages(manifest, values.images as string);
    const modelsDir = values.models ?? (await mkdtemp(join(tmpdir(), "bench-models-")));
    await setupModel({ modelsDir, download: pinnedDownload(modelsDir) });
    const { loadSiglip2 } = await import("../src/siglip2.ts");
    embedder = await loadSiglip2(modelsDir);
  }
  const result = await remoteRoundTrip({
    manifest,
    source,
    embedder,
    target,
    keep: values.keep,
  });
  console.log(`remote prefix ${result.prefix} (${values.keep ? "kept" : "dropped"})`);
  console.log(
    `collections: ${result.collections.map((c) => `${c.name} (${c.documents} documents)`).join(", ") || "none"}`,
  );
  console.log(
    `${result.searches - result.differences.length} of ${result.searches} searches matched`,
  );
  if (result.differences.length > 0) {
    console.error(`${result.differences.length} difference(s):\n${result.differences.join("\n")}`);
    process.exit(1);
  }
}

if (import.meta.main) {
  main().then(
    () => process.exit(0),
    (e: unknown) => {
      console.error(e instanceof Error ? e.message : String(e));
      process.exit(1);
    },
  );
}
