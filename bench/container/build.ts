/**
 * Builds the container bench's collection in a bucket, or leaves the one already there:
 * `node bench/container/build.ts --image full|slim [--documents 100000] [--models dir]`.
 * The bucket comes from the `BENCH_REMOTE_*` variables, as in `bench/remote.ts`.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadClap } from "../../src/clap.ts";
import { syncSource } from "../../src/contract.ts";
import type { Embedder } from "../../src/embedder.ts";
import { hostedEmbedder, listCollections, openIndex, type StoreSpec } from "../../src/index.ts";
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
  vendor: "qwen",
  model: "qwen3-embedding-0.6b",
} as const;

/** The prefix the collection for an image lives under, kept from one run to the next. */
export const prefixOf = (image: Image, documents: number) =>
  `groveindex-bench/${image}-${documents}`;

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
  const index = await openIndex({
    backend: "local",
    dir,
    store: o.store,
    embedder: embedder!,
    spaces,
    fields: SURFACE_FIELDS,
  });
  try {
    await syncSource(index, collection(o.documents, await sentences()), { batch: 5_000 });
  } finally {
    await closeIndex(index);
    await rm(dir, { recursive: true, force: true });
  }
  return true;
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
  const store = storeSpec(targetFromEnv(process.env), prefixOf(image, documents));
  const start = performance.now();
  const built = await build({ store, spaces: await spacesOf(image, values.models), documents });
  const seconds = Math.round((performance.now() - start) / 1000);
  console.log(built ? `Built ${documents} documents in ${seconds} s` : "Already built");
}
