/**
 * Builds the container bench's collection in a bucket, or leaves the one already there:
 * `node bench/container/build.ts --image full|slim [--documents 100000] [--models dir]`.
 * The bucket comes from the `BENCH_REMOTE_*` variables, as in `bench/remote.ts`.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { loadClap } from "../../src/clap.ts";
import { syncSource } from "../../src/sync-source.ts";
import { FORMAT_VERSION } from "../../src/index-format.ts";
import type { Embedder } from "../../src/embedder.ts";
import { hostedEmbedder, listCollections, openIndex, type StoreSpec } from "../../src/index.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
import { closeIndex, defaultModelsDir, SURFACE_FIELDS } from "../../src/surface.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { storeSpec, targetFromEnv } from "../remote.ts";
import { blended, collection, sentences } from "./collection.ts";

export const DOCUMENTS = 100_000;
export type Image = "full" | "slim";

/** The slim image's hosted embedder. */
export const HOSTED = {
  route: "cloudflare",
  vendor: "baai",
  model: "bge-base-en-v1.5",
} as const;

/** What the server must declare besides its own fields. */
export const BENCH_FIELDS = { topic: "string", part: "string" } as const;

/** The prefix the collection for an image lives under, kept from one run to the next of an index format. */
export const prefixOf = (image: Image, documents: number) =>
  `groveindex-bench/${image}${image === "slim" ? `-${HOSTED.model}` : ""}-${documents}-topics-format-${FORMAT_VERSION}`;

/** The spaces the image's server loads. */
export async function spacesOf(image: Image, models: string): Promise<Embedder[]> {
  if (image === "full")
    return [await loadSiglip2(models), await loadTextModel(models), await loadClap(models)];
  return [hostedEmbedder({ ...HOSTED, key: { keyEnv: "CLOUDFLARE_API_TOKEN" }, env: process.env })];
}

export async function build(o: { store: StoreSpec; spaces: Embedder[]; documents: number }) {
  const found = await listCollections(o.store);
  if (found.some((c) => c.name === "default" && c.documents === o.documents)) return false;
  const [embedder, ...spaces] = o.spaces.map(blended);
  const dir = await mkdtemp(join(tmpdir(), "container-bench-"));
  const fields = { ...SURFACE_FIELDS, ...BENCH_FIELDS };
  // A folder here is on its way into a bucket, so it keeps a bucket's tables.
  const store =
    "dir" in o.store
      ? await LanceStore.open(o.store.dir, {
          embedders: [embedder!, ...spaces],
          fields,
          bucketTables: true,
        })
      : o.store;
  const index = await openIndex({
    backend: "local",
    dir,
    store,
    embedder: embedder!,
    spaces,
    fields,
  });
  try {
    await syncSource(index, collection(o.documents, await sentences()), { batch: 5_000 });
  } finally {
    await closeIndex(index);
    await rm(dir, { recursive: true, force: true });
  }
  return true;
}

/**
 * Puts a folder's index into a bucket as docs/operations.md restores a backup: nothing under the
 * prefix first, then every file. Writing the documents to the bucket itself would take hours.
 */
export async function restore(folder: string, client: S3Client, Bucket: string, prefix: string) {
  let ContinuationToken: string | undefined;
  do {
    const page = await client.send(
      new ListObjectsV2Command({ Bucket, Prefix: `${prefix}/`, ContinuationToken }),
    );
    const Objects = (page.Contents ?? []).map(({ Key }) => ({ Key }));
    if (Objects.length)
      await client.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects } }));
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  const files = (await readdir(folder, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
  const left = files.values();
  await Promise.all(
    Array.from({ length: 16 }, async () => {
      for (const file of left) {
        const Key = `${prefix}/${relative(folder, file).replaceAll("\\", "/")}`;
        await client.send(new PutObjectCommand({ Bucket, Key, Body: await readFile(file) }));
      }
    }),
  );
  return files.length;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      image: { type: "string", default: "full" },
      documents: { type: "string", default: String(DOCUMENTS) },
      models: { type: "string", default: defaultModelsDir() },
    },
  });
  const image = values.image as Image;
  const documents = Number(values.documents);
  const target = targetFromEnv(process.env);
  const prefix = prefixOf(image, documents);
  const since = (start: number) => `${Math.round((performance.now() - start) / 1000)} s`;
  const there = await listCollections(storeSpec(target, prefix)).catch(() => []);
  if (there.some((c) => c.name === "default" && c.documents === documents)) {
    console.log("Already built");
    process.exit();
  }
  const folder = await mkdtemp(join(tmpdir(), "container-index-"));
  try {
    const start = performance.now();
    await build({
      store: { dir: folder },
      spaces: await spacesOf(image, values.models),
      documents,
    });
    console.log(`Built ${documents} documents in a folder in ${since(start)}`);
    const client = new S3Client({
      endpoint: target.endpoint,
      region: target.region ?? "auto",
      forcePathStyle: true,
    });
    const copying = performance.now();
    const files = await restore(folder, client, target.bucket, prefix);
    client.destroy();
    console.log(`Restored its ${files} files into the bucket in ${since(copying)}`);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
