/**
 * The remote-store round trip: the labelled library's index is written to an object-store bucket
 * under a fresh prefix, rebuilt there, then read back by a fresh read-only index, and every search
 * must return the same ids in the same order as the local index.
 *
 * `node bench/remote.ts [--fixture] [--models dir] [--images dir]`. The bucket comes from
 * `BENCH_REMOTE_BUCKET` (a bucket name, or a `file://` folder for an offline run),
 * `BENCH_REMOTE_ENDPOINT` (required for a bucket name), `BENCH_REMOTE_REGION` (default "auto"),
 * and the keys from `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`, which are never printed.
 * The prefix is left in the bucket: the workflow's cleanup deletes it.
 */
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type FindQuery,
  type Index,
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

/** Where the remote index lives: a bucket name with its endpoint, or a `file://` folder. */
export interface RemoteTarget {
  bucket: string;
  endpoint?: string;
  region?: string;
  env: Record<string, string | undefined>;
}

/** Reads the target from the environment, naming the missing variable when one is. */
export function targetFromEnv(env: Record<string, string | undefined>): RemoteTarget {
  const bucket = env.BENCH_REMOTE_BUCKET;
  if (!bucket) throw new Error("Set BENCH_REMOTE_BUCKET to a bucket name or a file:// folder");
  if (bucket.startsWith("file://")) return { bucket, env };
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
  return { bucket, endpoint, region: env.BENCH_REMOTE_REGION || "auto", env };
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
  /** Runs after the rebuild and before the read, with the remote store's location. */
  afterWrite?: (remote: { uri: string }) => Promise<void> | void;
}

export interface RoundTrip {
  prefix: string;
  searches: number;
  differences: string[];
}

/** The hit ids in order, or the error's message: a search that throws differs too. */
const ids = async (index: Index, q: FindQuery): Promise<string[]> => {
  try {
    return (await index.find(q)).hits.map((h) => h.id);
  } catch (e) {
    return [`error: ${e instanceof Error ? e.message : String(e)}`];
  }
};

export async function remoteRoundTrip(o: RoundTripOptions): Promise<RoundTrip> {
  const bench = await openBench(o.embedder);
  const scratch = await mkdtemp(join(tmpdir(), "bench-remote-"));
  const stores: Store[] = [];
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

    const prefix = freshPrefix();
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

    const reader = await openIndex({
      ...common,
      dir: join(scratch, "reader-lock"),
      store: await open(),
      readOnly: true,
    });

    const first = manifest.labels[0];
    if (first === undefined) throw new Error("the manifest has no labels");
    const queries: { name: string; query: FindQuery }[] = [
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
    const differences: string[] = [];
    for (const { name, query } of queries) {
      const local = await ids(tree.index, query);
      const remote = await ids(reader, query);
      if (local.join() !== remote.join()) {
        differences.push(`${name}: local [${local.join(", ")}] remote [${remote.join(", ")}]`);
      }
    }
    const [localStatus, remoteStatus] = [await tree.index.status(), await reader.status()];
    if (localStatus.documents !== remoteStatus.documents) {
      differences.push(
        `documents: local ${localStatus.documents} remote ${remoteStatus.documents}`,
      );
    }
    return { prefix, searches: queries.length, differences };
  } finally {
    for (const store of stores) (store as { close?: () => void }).close?.();
    await bench.close();
    await rm(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      fixture: { type: "boolean", default: false },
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
  const result = await remoteRoundTrip({ manifest, source, embedder, target });
  console.log(`remote prefix ${result.prefix}`);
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
