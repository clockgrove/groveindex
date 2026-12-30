import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { connect, type Table } from "@lancedb/lancedb";
import { BENCH_FIELDS, build, prefixOf } from "../../bench/container/build.ts";
import {
  BESIDE,
  besideId,
  blended,
  collection,
  idOf,
  pictureHash,
  queries,
  random,
  RECIPE,
  sentences,
} from "../../bench/container/collection.ts";
import { ServerHere } from "../../bench/container/here.ts";
import { indexes } from "../../bench/container/indexes.ts";
import { lookups } from "../../bench/container/lookups.ts";
import { percentile } from "../../bench/container/percentile.ts";
import { startMs, woken } from "../../bench/container/restart.ts";
import {
  diskRow,
  explanation,
  interactive,
  longest,
  named,
  filled,
  givenUp,
  measuresOf,
  measureImages,
  measureSizes,
  perSearch,
  requestsPerFind,
  redacted,
  remove,
  serverConfig,
  smallest,
  toBucket,
  verdicts,
  warmTimes,
  withRequests,
} from "../../bench/container/run.ts";
import { inNumbers, sizeOf } from "../../bench/container/size.ts";
import { DirectWriter } from "../../bench/container/writer.ts";
import driver, { type DriverEnv, type Timings } from "../../bench/container/src/index.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { cosine, type Embedder } from "../../src/embedder.ts";
import { openIndex } from "../../src/index.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "../../src/keys.ts";
import { sha256Hex } from "../../src/source.ts";
import { closeIndex, SURFACE_FIELDS } from "../../src/surface.ts";
import { syncSource } from "../../src/sync-source.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { serveEnv } from "../helpers/serve.ts";

let dir: string;
let lines: string[];

before(async () => {
  dir = await tempDir("bench-container");
  lines = await sentences();
});
after(() => cleanup(dir));

it("builds the collection and the one beside it once, with their rows", {
  timeout: 120_000,
}, async () => {
  const kinds = Map.groupBy(
    Array.from({ length: 10_000 }, (_, n) => idOf(n).split("-")[0]),
    (kind) => kind,
  );
  assert.deepEqual(Object.fromEntries([...kinds].map(([kind, all]) => [kind, all.length])), {
    text: 6_000,
    image: 3_800,
    recording: 150,
    video: 50,
  });
  const store = { dir: join(dir, "store") };
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  assert.equal(await build({ store, spaces, documents: 100 }), true);
  assert.equal(await build({ store, spaces, documents: 100 }), false);
  const db = await connect(store.dir);
  const name = (await db.tableNames()).find((table) => table.startsWith("documents_"))!;
  const table = await db.openTable(name);
  // Each document has a row of its own beside these. The first 100 hold one video and three recordings.
  assert.equal(
    await table.countRows("tree = 'default' AND id IS NOT NULL"),
    60 * 4 + 36 * 2 + 3 * (30 + 6 + 1) + (30 + 30 + 6 + 1),
  );
  assert.equal(await table.countRows(`tree = '${BESIDE}' AND id IS NOT NULL`), 5 * 4);
  assert.equal(await table.countRows(`tree = 'default' AND id = '${besideId(100, 0)}'`), 0);
  db.close();
});

/** What a folder's tables hold, without the number of the save that wrote it. */
async function held(dir: string) {
  const db = await connect(dir);
  try {
    const name = (await db.tableNames()).find((table) => table.startsWith("documents_"))!;
    const [rows, vectors] = [await db.openTable(name), await db.openTable("vectors")];
    const all = async (table: Table, where: string) =>
      (await table.query().where(where).toArray())
        .map((row) => JSON.stringify({ ...row, _seq: 0 }))
        .sort();
    const outside: number[] = [];
    for (const table of [rows, vectors])
      for (const { name } of await table.listIndices())
        outside.push((await table.indexStats(name))!.numUnindexedRows);
    return {
      rows: await all(rows, "_row <> 'built' AND _row <> 'embedders'"),
      records: await rows.countRows("_row IN ('built', 'embedders')"),
      vectors: await all(vectors, "sha256 IS NOT NULL"),
      outside,
    };
  } finally {
    db.close();
  }
}

it("writes the rows and vectors that the indexer would, without it", {
  timeout: 120_000,
}, async () => {
  const [indexed, direct] = [join(dir, "by-indexer"), join(dir, "direct")];
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  // One round of the mix.
  await build({ store: { dir: direct }, spaces, documents: 200, part: 80 });
  const ids = {
    default: Array.from({ length: 200 }, (_, n) => idOf(n)),
    [BESIDE]: Array.from({ length: 10 }, (_, n) => besideId(200, n)),
  };
  const [embedder, ...others] = spaces.map(blended);
  for (const [name, own] of Object.entries(ids)) {
    const index = await openIndex({
      backend: "local",
      dir: join(dir, `state-${name}`),
      store: { dir: indexed },
      collection: name,
      embedder: embedder!,
      spaces: others,
      fields: { ...SURFACE_FIELDS, ...BENCH_FIELDS },
    });
    await syncSource(index, collection(own, lines));
    await closeIndex(index);
  }
  const [theirs, own] = [await held(indexed), await held(direct)];
  // The rows of docs/bench.md: 120 texts, 76 images, 3 recordings and a video, each with its record.
  assert.equal(own.rows.length, 120 * 4 + 76 * 2 + 3 * 37 + 67 + 200 + 10 * 5);
  assert.deepEqual(own.rows, theirs.rows);
  assert.deepEqual(own.vectors, theirs.vectors);
  assert.equal(own.records, theirs.records);
  assert.ok(own.outside.length > 0 && own.outside.every((rows) => rows === 0));
});

it("labels a passage for a model that reads labels as the indexer does", {
  timeout: 120_000,
}, async () => {
  const model = new ScriptedEmbedder();
  const space = Object.assign(Object.create(model) as ScriptedEmbedder, {
    embedTexts: model.embedTexts.bind(model),
    passageModel: { prefix: "passage: ", window: 10_000, count: (text: string) => text.length },
  });
  const embedded = async (work: (spaces: Embedder[]) => Promise<unknown>) => {
    const texts: string[] = [];
    const embedTexts = (all: string[]) => {
      texts.push(...all);
      return space.embedTexts(all);
    };
    await work([Object.assign(Object.create(space) as Embedder, { embedTexts })]);
    return [...new Set(texts)].sort();
  };
  // A recording and a video too: their transcripts are labelled by their title.
  const source = collection(["text-0", "image-3", "recording-29", "video-4"], lines);
  const fields = { ...SURFACE_FIELDS, ...BENCH_FIELDS };
  const direct = await embedded(async (spaces) => {
    const writer = await DirectWriter.create(join(dir, "labels"), spaces, fields, ["default"]);
    await writer.append("default", source);
    writer.close();
  });
  const indexer = await embedded(async ([embedder]) => {
    const index = await openIndex({
      backend: "local",
      dir: join(dir, "labels-state"),
      store: { dir: join(dir, "labels-indexer") },
      embedder: embedder!,
      fields,
    });
    await syncSource(index, source);
    await closeIndex(index);
  });
  assert.ok(direct.length > 12);
  assert.deepEqual(direct, indexer);
});

it("gives each document a hash of its own, and its recipe a copy of its own", async () => {
  const ids = Array.from({ length: 200 }, (_, n) => idOf(n));
  const source = collection(ids, lines);
  const hashes = await Promise.all(
    (await source.list()).map(async (item) => {
      const { bytes, sha256 } = await source.load(item);
      return sha256 ?? sha256Hex(bytes);
    }),
  );
  assert.equal(new Set(hashes).size, ids.length);
  assert.match(prefixOf("full", 100), new RegExp(`-100-.*recipe-${RECIPE}-`));
  // What the recipe makes of these sentences. When this differs, change RECIPE with it.
  const words = Array.from({ length: 80 }, (_, n) => `Sentence number ${n} of the recipe.`);
  const made = createHash("sha256");
  const [text, image, sound] = await Promise.all(
    ["text-0", "image-3", "recording-29"].map(async (id) => {
      const fixed = collection([id], words);
      const [item] = await fixed.list();
      made.update(JSON.stringify(item));
      return (await fixed.load(item!)).views;
    }),
  );
  const space = blended(new ScriptedEmbedder());
  const audio = blended(new ScriptedAudioEmbedder());
  for (const [vector] of [
    await space.embedTexts([text![0]!.text!]),
    await space.embedImages!([image![0]!.image!]),
    await audio.embedAudio!([sound![0]!.audio!]),
  ])
    made.update(Array.from(vector!, (x) => x.toFixed(4)).join());
  assert.deepEqual([RECIPE, made.digest("hex").slice(0, 16)], [3, "18203c03af7b9dfa"]);
});

it("times lookups with and without their indexes, and puts the indexes back", {
  timeout: 120_000,
}, async () => {
  const store = { dir: join(dir, "indexed") };
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  await build({ store, spaces, documents: 60 });
  const names = async () => {
    const db = await connect(store.dir);
    const all: string[] = [];
    for (const table of await db.tableNames())
      for (const index of await (await db.openTable(table)).listIndices())
        all.push(`${table} ${index.columns} ${index.indexType}`);
    db.close();
    return all.sort();
  };
  const before = await names();
  const lines = await indexes(store.dir, { documents: 60, searches: 5, log: () => {} });
  assert.deepEqual(await names(), before);
  const rows = lines.filter((line) => /^\| (Rows|Sources|Cached)/.test(line));
  assert.deepEqual(
    rows.map((row) => row.split(" | ")[0]),
    [
      "| Rows by `key`",
      "| Rows by `id`",
      "| Rows by `uri`",
      "| Rows by `sha256`",
      "| Sources by (`tree`, `path`)",
      "| Cached vectors by (`embedder`, `sha256`)",
    ],
  );
  for (const row of rows) assert.match(row, /( \| \d+\.\d){4} \|$/);
  assert.match(lines.at(-1)!, /^Built again: .*documents `key` .*vectors `sha256` \d/);
});

it("gives pictures and sounds bytes of their own, also where their names share a seed", async () => {
  const load = async (id: string) => {
    const source = collection([id], lines);
    return source.load((await source.list())[0]!);
  };
  // Pairs of a million documents whose names give `random` the same seed.
  const images = ["image-109918", "image-404403"];
  const windows = ["recording-43994-15", "recording-81814-14"];
  for (const [a, b] of [images, windows]) assert.equal(random(a!)(), random(b!)());
  const [one, other] = await Promise.all(images.map(load));
  assert.notDeepEqual(one!.bytes, other!.bytes);
  assert.equal(pictureHash(images[0]!), sha256Hex(one!.bytes));
  const heard = async (id: string, view: string) =>
    (await load(id)).views.find((v) => v.view === view)!.audio!;
  assert.notDeepEqual(await heard("recording-43994", "w15"), await heard("recording-81814", "w14"));
});

it("blends the embeddings of a passage's own sentences", async () => {
  const inner = new ScriptedEmbedder();
  const space = blended(inner);
  assert.equal(space.id, inner.id);
  const first = "The last ferry leaves the harbour at nine.";
  const [passage] = await space.embedTexts([`${first}\nA red lantern hangs over the door.`]);
  const [own, other] = await inner.embedTexts([first, "Bread rises twice before it bakes."]);
  assert.ok(cosine(passage!, own!) > 0.5);
  assert.ok(cosine(passage!, own!) > cosine(passage!, other!));
  assert.ok(Math.abs(cosine(passage!, passage!) - 1) < 1e-6);
});

it("embeds no document's name, of which there are as many as documents", async () => {
  const inner = new ScriptedEmbedder();
  const embedded: string[] = [];
  const embedTexts = inner.embedTexts.bind(inner);
  inner.embedTexts = (texts) => {
    embedded.push(...texts);
    return embedTexts(texts);
  };
  const [one, other] = await blended(inner).embedTexts([
    `text-1\n${lines[0]}`,
    `text-2\n${lines[0]}`,
  ]);
  assert.deepEqual(embedded, [lines[0]]);
  assert.ok(cosine(one!, other!) > 0.9 && cosine(one!, other!) < 1 - 1e-6);
});

it("asks no query twice", () => {
  for (const kind of ["words", "like"] as const) {
    const all = queries(kind, 60, lines).map((q) => JSON.stringify(q));
    assert.equal(new Set(all).size, 60, kind);
  }
});

it("names the smallest size that meets the ceiling", () => {
  assert.equal(percentile([5, 1, 4, 2, 3], 50), 3);
  assert.equal(
    percentile(
      Array.from({ length: 200 }, (_, i) => i + 1),
      95,
    ),
    190,
  );
  const rows = [
    { image: "full" as const, size: "standard-2", words: 600, like: 900 },
    { image: "full" as const, size: "standard-3", words: 500, like: 900 },
  ];
  assert.equal(smallest(rows, "full"), "standard-3");
  assert.equal(smallest(rows, "slim"), undefined);
});

it("gives the most the index folder took as a multiple of the index", () => {
  const disk = { size: 12_000, before: 5_000, most: 9_600, folder: 3_000, folderMost: 5_400 };
  assert.equal(
    diskRow("full", "standard-2", 100_000, 2_831_200_000, disk),
    "| full | `standard-2` | 100000 | 12000 | 5000 | 9600 | 2700 | 3000 | 5400 | 2.0 |",
  );
});

it("says where a search's time went by model, stage, processor and waiting", () => {
  const metrics = (n: number, s: { find: number; text: number; pictures: number; cpu: number }) =>
    [
      `groveindex_request_duration_seconds_count{operation="find"} ${n}`,
      `groveindex_request_duration_seconds_sum{operation="find"} ${s.find}`,
      `groveindex_find_stage_duration_seconds_sum{stage="words"} ${s.find / 2}`,
      `groveindex_find_embed_duration_seconds_sum{space="text-model"} ${s.text}`,
      `groveindex_find_embed_duration_seconds_sum{space="picture-model"} ${s.pictures}`,
      'groveindex_find_embed_duration_seconds_sum{space="sound-model"} 3',
      `process_cpu_seconds_total ${s.cpu}`,
    ].join("\n");
  const start = metrics(10, { find: 1, text: 1, pictures: 1, cpu: 50 });
  const spent = (after: string) =>
    perSearch(start, after, ["text-model", "picture-model", "sound-model"]);
  const together = spent(metrics(20, { find: 5, text: 1.5, pictures: 2, cpu: 51 }));
  const alone = spent(metrics(20, { find: 2, text: 1.2, pictures: 1.3, cpu: 50.9 }));
  // A model that embedded nothing in between is left out.
  assert.deepEqual(Object.keys(alone.models), ["text-model", "picture-model"]);
  assert.deepEqual(
    explanation("`standard-2` | words", {
      together: { concurrency: 4, p50: 420, spent: together },
      alone: { p50: 130, spent: alone },
    }),
    [
      "| `standard-2` | words | 4 | 420 | text-model 50, picture-model 100 | 0 | 200 | 0 | 0 | 0 | 0 | 400 | 100 | 300 |",
      "| `standard-2` | words | 1 | 130 | text-model 20, picture-model 30 | 0 | 50 | 0 | 0 | 0 | 0 | 100 | 90 |  |",
    ],
  );
});

it("counts a server's requests to its bucket between two readings of its metrics", () => {
  const read = (get: number, list?: number) =>
    [
      `groveindex_copy_requests_total{operation="GetObject"} ${get}`,
      ...(list ? [`groveindex_copy_requests_total{operation="ListObjectsV2"} ${list}`] : []),
      'groveindex_requests_total{operation="find",outcome="ok"} 9',
    ].join("\n");
  assert.deepEqual(
    [...toBucket(read(4), read(6, 1))],
    [
      ["GetObject", 2],
      ["ListObjectsV2", 1],
    ],
  );
  assert.deepEqual([...toBucket(read(4), read(4))], []);
});

it("names the smallest size within the interactive ceiling, or how far each is from it", () => {
  const rows = [
    { image: "full" as const, size: "standard-2", words: 1_808, like: 8_717 },
    { image: "full" as const, size: "standard-4", words: 462, like: 1_136 },
    { image: "slim" as const, size: "basic", words: 1_001 },
    { image: "slim" as const, size: "standard-1", words: 1_000 },
  ];
  assert.equal(interactive(rows, "full"), undefined);
  assert.deepEqual(named(rows, "full"), [
    "Interactive ceiling, 95% of searches by words and with a picture within 1000 ms, full image: no measured size meets it. `standard-2` misses it for words by 808 ms and picture by 7717 ms; `standard-4` misses it for picture by 136 ms.",
    "95% of searches by words within 500 ms, full image: the smallest is `standard-4` of the measured sizes `standard-2`, `standard-4`.",
  ]);
  assert.deepEqual(named(rows, "slim"), [
    "Interactive ceiling, 95% of searches by words within 1000 ms, slim image: the smallest measured size that meets it is `standard-1`.",
    "95% of searches by words within 500 ms, slim image: none of the measured sizes `basic`, `standard-1`.",
  ]);
});

it("says which size reaches the ceiling for each kind of search, and by how much the nearest misses it", () => {
  const rows = [
    { image: "full" as const, size: "standard-2", words: 900, like: 2_400 },
    { image: "full" as const, size: "standard-4", words: 450, like: 1_250 },
  ];
  assert.deepEqual(verdicts(rows, "full", 1_000_000), [
    "Words, 1,000,000 documents, the full image: `standard-2` is the smallest size measured with a p95 within 1000 ms.",
    "One image `like`, 1,000,000 documents, the full image: no size measured has a p95 within 1000 ms. The nearest, `standard-4`, is 250 ms over.",
  ]);
  assert.deepEqual(verdicts(rows, "slim", 1_000_000), []);
  assert.match(
    named(rows, "full")[1]!,
    /within 500 ms.* is `standard-4` of the measured sizes `standard-2`, `standard-4`\.$/,
  );
});

it("counts the requests of the measured searches alone, for each of them, with the memory after", async () => {
  let gets = 0;
  const metrics = async () =>
    `groveindex_copy_requests_total{operation="GetObject"} ${gets}\nprocess_resident_memory_bytes ${gets * 1e6}`;
  const { timings, cells } = await withRequests({
    metrics,
    restMs: 1,
    search: (warmed) =>
      warmTimes({
        queries: Array.from({ length: 6 }, (_, i) => ({ words: String(i) })),
        batch: 2,
        // The first two fill the caches, with many requests.
        find: async (some) => {
          gets += some[0]!.words === "0" ? 100 : 1;
          return { ms: some.map(({ words }) => Number(words)), hits: [1, 1], errors: [] };
        },
        warmed,
      }),
  });
  assert.deepEqual([timings.ms, timings.errors], [[2, 3, 4, 5], []]);
  assert.deepEqual(cells, [4, "GetObject 0.5 (2 in all, 0 at rest)", 102]);
  const read = (sent: number) => `groveindex_copy_requests_total{operation="GetObject"} ${sent}`;
  const all = { idle: read(0), rested: read(1), warmed: read(101), after: read(103) };
  assert.equal(requestsPerFind(all, 4, 3), "GetObject 0.5 (2 in all, 3 at rest)");
  assert.equal(requestsPerFind({ ...all, rested: all.idle, after: all.warmed }, 4, 1), "none");
});

it("waits for a large index to be downloaded and opened, and not long for a server that has none", () => {
  const minute = 60_000;
  const bytes = 7e9;
  // 700 seconds of download, and then a minute of opening, with many quick failures.
  assert.equal(givenUp(50, 700_000 + minute, bytes), false);
  assert.equal(givenUp(50, startMs(bytes) + 1, bytes), true);
  assert.equal(givenUp(19, 5 * minute, 0), false);
  assert.equal(givenUp(20, 5 * minute, 0), true);
  assert.equal(givenUp(3, 31 * minute, 0), true);
});

/** Runs the parts at three sizes, and gives what was done in order. These servers never get ready. */
async function measuring(given: string, never: string[] = []) {
  const done: string[] = [];
  let server = "";
  const note =
    (what: string) =>
    async (...about: unknown[]) => {
      done.push([what, ...about].join(" "));
    };
  const missing = await measureSizes(["small", "middle", "large"], measuresOf(given), {
    copy: note("copy"),
    deploy: async (size, kind) => {
      server = `${size} ${kind}`;
    },
    ready: async () => {
      if (never.includes(server)) throw new Error("not ready");
      done.push(`ready ${server}`);
    },
    never: (size, kind, error) => done.push(`never ${size} ${kind}: ${(error as Error).message}`),
    flat: note("flat"),
    searches: note("searches"),
    compare: note("compare"),
    lookups: note("lookups"),
    starts: note("starts"),
    writes: note("writes"),
    end: note("end"),
    beside: note("beside"),
  });
  return { done, missing };
}

it("measures what the docs need before the starts, and any part alone", async () => {
  const { done, missing } = await measuring("all");
  assert.deepEqual(missing, []);
  assert.deepEqual(done.slice(0, done.indexOf("copy", 1)), [
    "copy",
    "ready small flat",
    "flat small",
    "ready small indexed",
    "searches small",
    "compare quality,indexes",
    "lookups small",
    "starts small true",
    "writes small true",
    "end small",
    "ready small beside",
    "beside small",
  ]);
  // The other sizes do not compare the same copy again.
  assert.equal(done.filter((line) => /^(compare|beside)/.test(line)).length, 2);
  assert.ok(done.includes("starts large false"));
  assert.deepEqual((await measuring("indexes")).done, ["copy", "compare indexes"]);
  assert.deepEqual((await measuring("flat")).done.slice(0, 4), [
    "copy",
    "ready small flat",
    "flat small",
    "copy",
  ]);
  assert.deepEqual([...measuresOf("searches indexes")], ["searches", "indexes"]);
  for (const wrong of ["", "search"]) assert.throws(() => measuresOf(wrong), /takes all, or some/);
  const table = ["", "A table.", "| Size | p50 |", "| --- | ---: |"];
  assert.deepEqual(filled(table), []);
  assert.equal(filled([...table, "| `basic` | 1 |"]).length, 5);
});

it("measures the next image when no size runs a server of the one before", async () => {
  const done: string[] = [];
  const lacking = await measureImages(["full", "slim"], async (image) => {
    done.push(image);
    return image === "full" ? ["flat", "indexed"] : [];
  });
  assert.deepEqual(done, ["full", "slim"]);
  assert.deepEqual(lacking, [
    "No size runs the server that compares every vector, or the server that uses its indexes, for the full image.",
  ]);
});

it("compares the indexes on the first size that runs a server with them, not one that compares every vector", async () => {
  const { done, missing } = await measuring("all", ["small indexed"]);
  assert.deepEqual(missing, []);
  assert.ok(done.includes("flat small"));
  assert.ok(done.includes("never small indexed: not ready"));
  assert.equal(done.indexOf("compare quality,indexes"), done.indexOf("searches middle") + 1);
  assert.equal(done.filter((line) => line.startsWith("compare")).length, 1);
  assert.ok(done.includes("starts middle true") && done.includes("beside middle"));
});

it("notes each server that never got ready, and measures the indexes without one", async () => {
  const none = ["small", "middle", "large"].map((size) => `${size} indexed`);
  const { done, missing } = await measuring("flat lookups indexes", none);
  assert.deepEqual(missing, ["indexed", "beside"]);
  assert.deepEqual(
    done.filter((line) => line.startsWith("never")),
    none.map((server) => `never ${server}: not ready`),
  );
  assert.equal(done.filter((line) => line.startsWith("flat")).length, 3);
  assert.equal(done.at(-1), "compare indexes");
});

it("reads the longest commit of a table from the server's timings", () => {
  const timings = ["embed;dur=900.0, documents;dur=41.5, total;dur=950.0", null, "documents;dur=7"];
  assert.equal(longest(timings, "documents"), 41.5);
  assert.equal(longest(timings, "copy"), 0);
});

it("times the first search of a stopped server, and the one after warm", async (t) => {
  const env = {
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_INDEX: join(dir, "woken"),
    GROVEINDEX_PORT: "0",
  };
  const { secret, entry } = createKey({ scope: "write", label: "" });
  const config = { GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys: [entry] }) };
  let begun = Date.now();
  let server = await serveEnv(t, { ...env, ...config });
  const client = () => new GroveIndexClient({ url: server.url, key: secret, retries: 0 });
  await client().put({ id: "note", markdown: "# Harbour\n\nThe quillon ferry leaves at dusk." });
  let starting = Promise.resolve();
  const down = 700;
  const asked: string[] = [];
  const stopped = {
    kill: async () => {
      asked.push("kill");
      server.child.kill("SIGKILL");
      await server.closed;
      starting = sleep(down).then(async () => {
        begun = Date.now();
        server = await serveEnv(t, { ...env, ...config });
      });
    },
    find: async () => {
      const start = Date.now();
      const { hits } = await client().find({ words: "quillon" });
      assert.equal(hits[0]?.id, "note");
      asked.push("find");
      return Date.now() - start;
    },
    warm: async () => {
      await client().warm();
      if (!(await fetch(`${server.url}/readyz`)).ok) throw new Error("not ready");
      asked.push("warm");
    },
    age: async () => Math.floor((Date.now() - begun) / 1000),
  };
  const { cold, ready, next } = await woken({ wakes: 2, restMs: 0, ...stopped });
  await starting;
  assert.deepEqual([cold.length, ready.length, next.length], [2, 2, 2]);
  const one = ["kill", "find", "kill", "warm", "find"];
  assert.deepEqual(asked, [...one, ...one]);
  // The time without a server counts, and the search after warm is timed by itself.
  assert.ok([...cold, ...ready].every((ms) => ms >= down));
  assert.ok(Math.max(...next) < Math.min(...ready));
  begun = Date.now() - 60_000;
  await assert.rejects(
    woken({ wakes: 1, restMs: 0, ...stopped, kill: async () => {} }),
    /^Error: The server is 6\d s old, /,
  );
});

it("deploys the template with its own name, size, bucket and settings", async () => {
  const template = await readFile("deploy/cloudflare/wrangler.jsonc", "utf8");
  const config = serverConfig(template, {
    size: "basic",
    bucket: "b",
    vars: { GROVEINDEX_SPEECH: "none" },
    region: "ENAM",
  });
  assert.equal(config.vars.SERVER_LOCATION, "enam");
  assert.equal(config.vars.SERVER_SIZE, "basic");
  assert.equal(config.r2_buckets[0].bucket_name, "b");
  assert.equal(config.vars.GROVEINDEX_SPEECH, "none");
  assert.equal(config.vars.GROVEINDEX_COPY_REGION, "auto");
});

it("takes a size by its name or in numbers", () => {
  assert.equal(sizeOf("standard-4"), "standard-4");
  assert.deepEqual(sizeOf("8/24576/40000"), { vcpu: 8, memoryMib: 24_576, diskMb: 40_000 });
  assert.deepEqual(inNumbers("standard-2"), { vcpu: 1, memoryMib: 6144, diskMb: 12_000 });
  for (const wrong of ["standard-9", "8/24576", "8/a/40000", "8/24576/40000/1", "8/24576/10"])
    assert.throws(() => sizeOf(wrong), /is not one of/, wrong);
});

it("reaches a server in Docker on this machine as a deployed one", {
  skip: process.platform === "win32" && "its docker is a shell script",
}, async (t) => {
  const asked: string[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    asked.push(`${request.method} ${request.url} ${request.headers.authorization} ${body}`);
    response.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { port } = server.address() as AddressInfo;
  const bin = join(dir, "bin");
  await mkdir(bin);
  // Says where the server is, and writes down what it is asked.
  const script = `#!/bin/sh\necho "$@" >> "${bin}/said"\n[ "$1" = port ] && echo 127.0.0.1:${port}\nexit 0\n`;
  await writeFile(join(bin, "docker"), script, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });
  const here = new ServerHere("bench-here", bin);
  await here.start({
    image: "an-image",
    size: inNumbers("standard-4"),
    settings: [["GROVEINDEX_COPY", "s3://a/b"]],
  });
  assert.equal(await readFile(join(bin, "server.env"), "utf8"), "GROVEINDEX_COPY=s3://a/b\n");
  const reach = here.worker({ BENCH_KEY: "bench" } as Parameters<ServerHere["worker"]>[0]);
  const answer = await reach("http://here/through/v1/find?a=b", {
    method: "POST",
    headers: { authorization: "Bearer bench", "x-authorization": "Bearer key" },
    body: "a body",
  });
  assert.equal(await answer.text(), "{}");
  assert.deepEqual(asked, ["POST /v1/find?a=b Bearer key a body"]);
  await here.end();
  const said = (await readFile(join(bin, "said"), "utf8")).trim().split("\n");
  const started = said.find((line) => line.startsWith("run "))!;
  assert.match(started, /--cpus 4 --memory 12288m --memory-swap 12288m .* an-image$/);
  assert.equal(said.at(-1), "volume rm --force bench-here");
});

it("removes the server's container and both Workers, and says what it could not", async () => {
  const calls: string[] = [];
  const wrangler = (args: string[]) => {
    calls.push(args.slice(0, 3).join(" "));
    if (args[1] === "images") {
      if (args[3]?.endsWith("wrangler-b"))
        throw new Error("Failed to retrieve info for wrangler-b: 404");
      return args[2] === "list"
        ? `[{ "name": "groveindex-bench-server-groveindexserver-server", "tags": ["wrangler-b", "wrangler-a"] },
            { "name": "another-groveindex-bench-server-groveindexserver-server", "tags": ["wrangler-a"] }]`
        : "";
    }
    return args[1] === "list"
      ? `a notice\n${JSON.stringify([
          { id: "1", name: "groveindex-bench-server-groveindexserver" },
          { id: "2", name: "another" },
        ])}`
      : "";
  };
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push(`${init.method} ${new URL(url).pathname.split("/").at(-1)}`);
    return new Response(null, { status: url.includes("driver") ? 404 : 403 });
  }) as unknown as typeof fetch;
  const failures = await remove(wrangler, { account: "a", token: "t", fetcher, waitMs: 0 });
  assert.deepEqual(calls, [
    "DELETE groveindex-bench-driver",
    "DELETE groveindex-bench-server",
    "containers list --per-page",
    "containers delete 1",
    ...Array(6).fill("containers list --per-page"),
    "containers images list",
    "containers images delete",
    "containers images delete",
  ]);
  assert.equal(failures.length, 2);
  assert.match(failures[0]!, /Worker groveindex-bench-server was not removed: .*403/);
  assert.match(failures[1]!, /still listed/);

  // Between two servers of a run the image stays, for the next one.
  calls.length = 0;
  await remove(wrangler, { account: "a", token: "t", fetcher, waitMs: 0, keepImages: true });
  assert.ok(calls.includes("containers delete 1"));
  assert.ok(!calls.some((call) => call.startsWith("containers images")));
});

it("leaves no part of the account's id in what it prints", () => {
  const account = "0123456789abcdef0123456789abcdef";
  const said = `env.STORE ("https://${account.slice(0, 29)}...") to registry/${account}/a, …${account.slice(-7)} at https://a-driver.name.workers.dev`;
  assert.equal(
    redacted(said, account),
    'env.STORE ("https://<account>...") to registry/<account>/a, …<account> at https://<a Worker>',
  );
  assert.equal(redacted(said, ""), said.replace("a-driver.name.workers.dev", "<a Worker>"));
});

it("times searches of a server through the caller's Worker", async (t) => {
  const served = join(dir, "served");
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  await build({ store: { dir: served }, spaces, documents: 50 });
  const api = createKey({ scope: "read", label: "" });
  const writer = createKey({ scope: "write", label: "" });
  const signing = createSigningKeyPair({ maxTokenLifetimeS: 300 });
  const metrics = createMetricsKey();
  const { url } = await serveEnv(t, {
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_INDEX: served,
    GROVEINDEX_PORT: "0",
    GROVEINDEX_CONFIG_JSON: JSON.stringify({
      keys: [api.entry, writer.entry],
      signingKeys: [signing.entry],
      tokenLifetimeCeilingS: 300,
      metricsKeys: [metrics.entry],
      fields: BENCH_FIELDS,
    }),
  });
  const env: DriverEnv = {
    API: {
      fetch: (input, init) =>
        fetch(String(input).replace("https://groveindex.internal", url), init),
    },
    GROVEINDEX_SERVER: {
      getByName: () => ({
        state: async () => ({ running: false }),
        machine: async () => "",
        failures: async () => "",
        work: async () => "",
        files: async () => "",
        kill: async () => {},
        damage: async () => "",
      }),
    },
    GROVEINDEX_ROUTER: {
      getByName: () => ({
        serving: async () => "a",
        route: async () => ({}),
        lose: async () => {},
      }),
    },
    BENCH_KEY: "bench",
    SIGNING_KEY_ID: signing.entry.keyId,
    SIGNING_KEY: signing.secret,
    API_KEY: api.secret,
    SERVER_LOCATION: "wnam",
    WRITE_KEY: writer.secret,
    METRICS_KEY: metrics.secret,
  };
  const call = (path: string, body?: unknown, key = "bench") =>
    driver.fetch(
      new Request(`https://driver${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${key}` },
        body: JSON.stringify(body ?? {}),
      }),
      env,
    );
  assert.equal((await call("/state", {}, "other")).status, 401);
  assert.deepEqual(await (await call("/state")).json(), { running: false });
  assert.ok(((await (await call("/warm")).json()) as { ms: number }).ms >= 0);
  env.API_KEY = "wrong";
  assert.match(
    await (await call("/warm")).text(),
    /^The driver failed: \w+: .* state: {"running":false}. Its answer: 200 /,
  );
  const before = await (await call("/metrics")).text();
  const found = (await (
    await call("/find", { queries: queries("words", 8, lines), concurrency: 4, retries: 0 })
  ).json()) as Timings;
  assert.deepEqual(found.errors, []);
  assert.equal(found.ms.length, 8);
  assert.ok(found.hits.every((hits) => hits > 0));
  for (const { name, reads, wrong } of lookups(50, 4, lines)) {
    const answer = await call("/read", { reads, concurrency: 2 });
    const { ids, errors } = (await answer.json()) as Timings & { ids: string[][] };
    assert.deepEqual(errors, [], name);
    for (const [i, found] of ids.entries()) assert.equal(wrong(found, i), undefined, name);
  }
  const { server, processor, models, stages } = perSearch(
    before,
    await (await call("/metrics")).text(),
    spaces.map(({ id }) => id),
  );
  assert.ok(server > 0 && stages.embed > 0 && stages.words > 0 && stages.vectors > 0);
  assert.ok(stages.rows <= server);
  assert.ok(processor > 0);
  // The searches are of words alone, and each scripted space embeds them.
  assert.deepEqual(Object.keys(models).sort(), spaces.map(({ id }) => id).sort());
  assert.ok(Object.values(models).every((ms) => ms > 0 && ms <= server));
  const pictures = await (await call("/metrics")).text();
  await call("/find", { queries: queries("like", 2, lines), concurrency: 1, retries: 0 });
  const like = perSearch(
    pictures,
    await (await call("/metrics")).text(),
    spaces.map(({ id }) => id),
  );
  assert.deepEqual(Object.keys(like.models), [spaces[0]!.id]);
  const put = (await (await call("/put")).json()) as Record<string, string>;
  assert.match(put.Markdown!, /^\d+ ms$/);
  // Only a machine that can start the sandbox reads files.
  assert.match(put.CSV!, /^(\d+ ms$|decode_failed: )/);
  const added = (await (await call("/add", { id: "bench-added-0" })).json()) as {
    put: number;
    found: number;
    timing: string;
  };
  assert.ok(added.put > 0 && added.found >= added.put);
  assert.match(added.timing, /\bdocuments;dur=/);
  const removed = await (await call("/remove", { ids: ["bench-added-0"] })).json();
  assert.equal((removed as { removed: number }).removed, 1);
  env.SIGNING_KEY_ID = "unknown";
  const refused = await call("/find", { queries: [{ words: "x" }], concurrency: 1, retries: 0 });
  assert.match(
    ((await refused.json()) as Timings).errors[0]!,
    /^unauthorized: .* The server's clock is -?[\d.]+ s ahead\.$/,
  );
});
