/**
 * Builds the container bench's collection in a folder and publishes its copy to a bucket, as a
 * server on a host does, or leaves the copy already there:
 * `node bench/container/build.ts --image full|slim [--documents 100000] [--models dir]`.
 * The bucket comes from the `BENCH_REMOTE_*` variables, as in `bench/remote.ts`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { loadClap } from "../../src/clap.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import type { Embedder } from "../../src/embedder.ts";
import { hostedEmbedder, listCollections, openIndex, type StoreSpec } from "../../src/index.ts";
import { setCacheLimit } from "../../src/lance-store.ts";
import { dropS3Object, listS3Objects } from "../../src/s3-request.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
import { closeIndex, defaultModelsDir, SURFACE_FIELDS } from "../../src/surface.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { storeSpec, targetFromEnv } from "../remote.ts";
import {
  BESIDE,
  besideId,
  besideOf,
  blended,
  collection,
  idOf,
  RECIPE,
  sentences,
} from "./collection.ts";
import { DirectWriter } from "./writer.ts";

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
 * format and of a recipe of the corpus. No server is deployed on it: each run measures a copy of its own.
 */
export const prefixOf = (image: Image, documents: number) =>
  `groveindex-bench/${image}${image === "slim" ? `-${HOSTED.model}` : ""}-${documents}-media-recipe-${RECIPE}-copy-format-${FOLDER_FORMAT_VERSION}-kept`;

/** The spaces the image's server loads. */
export async function spacesOf(image: Image, models: string): Promise<Embedder[]> {
  if (image === "full")
    return [await loadSiglip2(models), await loadTextModel(models), await loadClap(models)];
  return [hostedEmbedder({ ...HOSTED, key: { keyEnv: "CLOUDFLARE_API_TOKEN" }, env: process.env })];
}

/** The documents whose rows are appended at a time. */
const PART = 2_500;

const FIELDS = { ...SURFACE_FIELDS, ...BENCH_FIELDS };

/** One collection to build. */
interface Wanted {
  name: string;
  documents: number;
  id: (n: number) => string;
}

/**
 * Builds the collections in a folder, or answers false when they are there. Their rows are written
 * straight into LanceDB (`writer.ts`), and the search indexes are built once, at the end. A copy in
 * a bucket is published when all of it is there.
 */
export async function build(o: {
  store: { dir: string; copy?: Extract<StoreSpec, { dir: string }>["copy"] };
  spaces: Embedder[];
  documents: number;
  /** For tests: the documents whose rows are appended at a time. */
  part?: number;
  log?: (line: string) => void;
}) {
  const { part: size = PART } = o;
  const wanted: Wanted[] = [
    { name: "default", documents: o.documents, id: idOf },
    {
      name: BESIDE,
      documents: besideOf(o.documents),
      id: (n: number) => besideId(o.documents, n),
    },
  ];
  const { dir } = o.store;
  const found = await listCollections({ dir });
  const there = (w: Wanted) => found.some((c) => c.name === w.name && c.documents === w.documents);
  if (wanted.every(there)) return false;
  if (found.length)
    throw new Error(`The folder ${dir} holds a part of a build. Give an empty one.`);
  const embedders = o.spaces.map(blended);
  const lines = await sentences();

  const trees = wanted.map(({ name }) => name);
  const writer = await DirectWriter.create(dir, embedders, FIELDS, trees);
  try {
    for (const w of wanted)
      for (let from = 0; from < w.documents; from += size) {
        const count = Math.min(size, w.documents - from);
        const ids = Array.from({ length: count }, (_, n) => w.id(from + n));
        await writer.append(w.name, collection(ids, lines));
        if ((from / size) % 20 === 0) o.log?.(`${from + count} documents of ${w.name}`);
      }
    o.log?.("Building the search indexes");
    await writer.index();
  } finally {
    writer.close();
  }
  // Opening it with the copy publishes the folder, and closing it waits until all is there.
  if (o.store.copy) {
    o.log?.("Publishing the copy");
    await published(o.store, embedders);
  }
  return true;
}

async function published(store: StoreSpec, [embedder, ...spaces]: Embedder[]) {
  const dir = await mkdtemp(join(tmpdir(), "container-bench-"));
  const index = await openIndex({
    backend: "local",
    dir,
    store,
    collection: "default",
    embedder: embedder!,
    spaces,
    fields: FIELDS,
  });
  await closeIndex(index);
  await rm(dir, { recursive: true, force: true });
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
  // Nothing written is read again before the indexes are built.
  setCacheLimit(512 * 2 ** 20);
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
    await build({
      store: { dir: folder, copy },
      spaces: await spacesOf(image, values.models),
      documents,
      log: (line) => console.log(`${since(start)}: ${line}`),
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
