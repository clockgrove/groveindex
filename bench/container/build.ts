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
import { type Connection, connect, type Table } from "@lancedb/lancedb";
import { HeadObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { loadClap } from "../../src/clap.ts";
import { syncSource } from "../../src/sync-source.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { FOLDER_FORMAT_VERSION } from "../../src/index-format.ts";
import type { Embedder } from "../../src/embedder.ts";
import {
  hostedEmbedder,
  type Index,
  listCollections,
  openIndex,
  type StoreSpec,
} from "../../src/index.ts";
import { LanceStore, setCacheLimit } from "../../src/lance-store.ts";
import { dropS3Object, listS3Objects } from "../../src/s3-request.ts";
import { loadSiglip2 } from "../../src/siglip2.ts";
import { closeIndex, defaultModelsDir, SURFACE_FIELDS } from "../../src/surface.ts";
import { loadTextModel } from "../../src/text-model.ts";
import { storeSpec, targetFromEnv } from "../remote.ts";
import { BESIDE, besideId, besideOf, blended, collection, idOf, sentences } from "./collection.ts";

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
  `groveindex-bench/${image}${image === "slim" ? `-${HOSTED.model}` : ""}-${documents}-media-copy-format-${FOLDER_FORMAT_VERSION}-kept`;

/** The spaces the image's server loads. */
export async function spacesOf(image: Image, models: string): Promise<Embedder[]> {
  if (image === "full")
    return [await loadSiglip2(models), await loadTextModel(models), await loadClap(models)];
  return [hostedEmbedder({ ...HOSTED, key: { keyEnv: "CLOUDFLARE_API_TOKEN" }, env: process.env })];
}

/**
 * The documents the indexer makes rows of at a time. Each save into a folder costs more the larger
 * the folder is, so a large collection made in one takes days.
 */
const PART = 2_500;

const FIELDS = { ...SURFACE_FIELDS, ...BENCH_FIELDS };

/** One collection to build. */
interface Wanted {
  name: string;
  documents: number;
  id: (n: number) => string;
}

/**
 * Builds the collections in a folder, or answers false when they are there. The indexer makes the
 * rows of the first documents there, and of the others in small folders beside it. Those rows are
 * appended to the first tables as they are, and the search indexes are built once, at the end.
 * A copy in a bucket is published when all of it is there.
 */
export async function build(o: {
  store: { dir: string; copy?: Extract<StoreSpec, { dir: string }>["copy"] };
  spaces: Embedder[];
  documents: number;
  /** For tests: the documents the indexer makes rows of at a time. */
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

  /** Has the indexer write some documents of a collection into a folder. */
  const index = async (store: StoreSpec, { name, id }: Wanted, from: number, to: number) => {
    const ids = Array.from({ length: to - from }, (_, n) => id(from + n));
    await opened(store, embedders, name, (index) =>
      // Each part has an origin of its own: a sync removes what its origin no longer lists.
      syncSource(index, collection(ids, lines, `bench-${from}`), { batch: size }).then(() => {}),
    );
  };
  // The first of both collections, before the tables are large.
  for (const w of wanted) await index({ dir }, w, 0, Math.min(size, w.documents));
  const tables = await Tables.open(dir);
  try {
    for (const w of wanted)
      for (let from = size; from < w.documents; from += size) {
        const part = await mkdtemp(join(tmpdir(), "container-bench-"));
        try {
          await index({ dir: part }, w, from, Math.min(from + size, w.documents));
          await tables.append(part);
        } finally {
          await rm(part, { recursive: true, force: true });
        }
        if ((from / size) % 20 === 0) o.log?.(`${from} documents of ${w.name}`);
      }
  } finally {
    tables.close();
  }
  o.log?.("Building the search indexes");
  const store = await LanceStore.open(dir, { embedders, fields: FIELDS });
  try {
    await store.optimize();
  } finally {
    store.close();
  }
  // Opening it with the copy publishes the folder, and closing it waits until all is there.
  if (o.store.copy) {
    o.log?.("Publishing the copy");
    await opened(o.store, embedders, "default", async () => {});
  }
  return true;
}

async function opened(
  store: StoreSpec,
  [embedder, ...spaces]: Embedder[],
  collection: string,
  work: (index: Index) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), "container-bench-"));
  const index = await openIndex({
    backend: "local",
    dir,
    store,
    collection,
    embedder: embedder!,
    spaces,
    fields: FIELDS,
  });
  try {
    await work(index);
  } finally {
    await closeIndex(index);
    await rm(dir, { recursive: true, force: true });
  }
}

/** The tables of a folder that rows are appended to as they are, with no indexer. */
class Tables {
  private readonly db: Connection;
  private readonly rows: Table;
  private readonly vectors: Table;
  /** The start of the hash of each content whose vectors the cache holds, by its embedder. */
  private readonly cached = new Map<string, Set<number>>();

  private constructor(db: Connection, rows: Table, vectors: Table) {
    this.db = db;
    this.rows = rows;
    this.vectors = vectors;
  }

  static async open(dir: string) {
    const db = await connect(dir);
    const tables = new Tables(db, ...(await Tables.of(db)));
    await tables.fresh(tables.vectors);
    return tables;
  }

  private static async of(db: Connection): Promise<[Table, Table]> {
    const name = (await db.tableNames()).find((table) => table.startsWith("documents_"));
    if (!name) throw new Error("The index has no rows.");
    return [await db.openTable(name), await db.openTable("vectors")];
  }

  /** Notes the contents whose vectors a cache holds, and gives the hashes of those noted before. */
  private async fresh(vectors: Table): Promise<string[]> {
    const again = new Set<string>();
    const noted: [Set<number>, number][] = [];
    for await (const batch of vectors.query().select(["embedder", "sha256"]))
      for (const { embedder, sha256 } of batch) {
        const known = this.cached.get(embedder) ?? new Set();
        this.cached.set(embedder, known);
        // As many digits as a number holds exactly.
        const start = Number.parseInt(sha256.slice(0, 13), 16);
        if (known.has(start)) again.add(sha256);
        else noted.push([known, start]);
      }
    for (const [known, start] of noted) known.add(start);
    return [...again];
  }

  /** Appends the documents of another folder and their cached vectors. */
  async append(dir: string) {
    const db = await connect(dir);
    try {
      const [rows, vectors] = await Tables.of(db);
      // The records of the embedders and of each collection's build are there from the first part.
      const own = rows.query().where("_row IN ('part', 'document')");
      await this.rows.add(await own.toArrow());
      const again = await this.fresh(vectors);
      const others = vectors.query();
      if (again.length)
        others.where(`sha256 NOT IN (${again.map((sha256) => `'${sha256}'`).join(", ")})`);
      await this.vectors.add(await others.toArrow());
    } finally {
      db.close();
    }
  }

  close() {
    this.db.close();
  }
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
  // Each small folder is read once, so what LanceDB would keep of it only takes memory.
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
