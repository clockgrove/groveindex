/**
 * Builds the container bench's collection in a folder and publishes its copy to a bucket, as a
 * server on a host does, or leaves the copy already there:
 * `node bench/container/build.ts --image full|slim [--documents 100000] [--models dir]`.
 * The bucket comes from the `BENCH_REMOTE_*` variables, as in `bench/remote.ts`.
 */
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import {
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { loadClap } from "../../src/clap.ts";
import { syncSource } from "../../src/sync-source.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import type { Embedder } from "../../src/embedder.ts";
import { hostedEmbedder, listCollections, openIndex, type StoreSpec } from "../../src/index.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { dropS3Object, listS3Objects } from "../../src/s3-request.ts";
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

/**
 * The prefix the collection for an image lives under, kept from one run to the next of an index
 * format. No server is deployed on it: each run measures a copy of its own.
 */
export const prefixOf = (image: Image, documents: number) =>
  `groveindex-bench/${image}${image === "slim" ? `-${HOSTED.model}` : ""}-${documents}-topics-copy-format-${FOLDER_FORMAT_VERSION}-kept`;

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
  // A folder without a copy is on its way into a bucket file by file, so it keeps a bucket's tables.
  const store =
    "dir" in o.store && !o.store.copy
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
  const copy = storeSpec(target, prefix);
  // Written beside the copy once it is whole: a build that was cut off is made again.
  const whole = copyBucket({ ...copy, uri: `${copy.uri}-built` });
  const mark = new HeadObjectCommand(whole.target("built"));
  const built = await whole.client.send(mark).then(
    () => true,
    () => false,
  );
  if (built) {
    console.log("Already built");
    whole.close();
    process.exit();
  }
  const folder = await mkdtemp(join(tmpdir(), "container-index-"));
  try {
    const start = performance.now();
    const bucket = copyBucket(copy);
    for await (const { key } of listS3Objects(bucket, "")) await dropS3Object(bucket, key);
    bucket.close();
    // Closing the index publishes what the copy still lacks.
    await build({
      store: { dir: folder, copy },
      spaces: await spacesOf(image, values.models),
      documents,
    });
    await whole.client.send(new PutObjectCommand({ ...whole.target("built"), Body: "" }));
    console.log(
      `Built ${documents} documents in a folder and published its copy in ${since(start)}`,
    );
  } finally {
    whole.close();
    await rm(folder, { recursive: true, force: true });
  }
}
