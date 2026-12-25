import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { connect, type Table } from "@lancedb/lancedb";
import { BENCH_FIELDS, build } from "../bench/container/build.ts";
import {
  BESIDE,
  besideId,
  blended,
  collection,
  idOf,
  queries,
  sentences,
} from "../bench/container/collection.ts";
import { ServerHere } from "../bench/container/here.ts";
import { indexes } from "../bench/container/indexes.ts";
import { lookups } from "../bench/container/lookups.ts";
import {
  percentile,
  perSearch,
  redacted,
  remove,
  serverConfig,
  smallest,
  toBucket,
  verdicts,
} from "../bench/container/run.ts";
import { inNumbers, sizeOf } from "../bench/container/size.ts";
import driver, { type DriverEnv, type Timings } from "../bench/container/src/index.ts";
import { cosine } from "../src/embedder.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "../src/keys.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { serveEnv } from "./helpers/serve.ts";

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

/** What a folder's tables hold, without the number and the origin of the save that wrote it. */
async function held(dir: string) {
  const db = await connect(dir);
  try {
    const name = (await db.tableNames()).find((table) => table.startsWith("documents_"))!;
    const [rows, vectors] = [await db.openTable(name), await db.openTable("vectors")];
    const all = async (table: Table, where: string) =>
      (await table.query().where(where).toArray())
        .map((row) => JSON.stringify({ ...row, _seq: 0, _origin: "", provenance: "" }))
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

it("appends the rows the indexer makes in small folders as it would write them itself", {
  timeout: 120_000,
}, async () => {
  const [whole, parts] = [join(dir, "whole"), join(dir, "parts")];
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  await build({ store: { dir: whole }, spaces, documents: 200 });
  await build({ store: { dir: parts }, spaces, documents: 200, part: 40 });
  const [own, appended] = [await held(whole), await held(parts)];
  // Each document has a record beside its rows.
  assert.equal(own.rows.length, 200 * 5.05 + 10 * 5);
  assert.deepEqual(appended.rows, own.rows);
  assert.deepEqual(appended.vectors, own.vectors);
  assert.equal(appended.records, own.records);
  assert.ok(appended.outside.length > 0 && appended.outside.every((rows) => rows === 0));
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

it("blends the embeddings of a passage's own sentences", async () => {
  const inner = new ScriptedEmbedder();
  const space = blended(inner);
  assert.equal(space.id, inner.id);
  const [passage] = await space.embedTexts([`${lines[0]}\n${lines[1]}`]);
  const [own, other] = await inner.embedTexts([lines[0]!, lines[9]!]);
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

it("says which size reaches a ceiling, and by how much the nearest misses it", () => {
  const rows = [
    { image: "full" as const, size: "standard-2", words: 900, like: 2_400 },
    { image: "full" as const, size: "standard-4", words: 450, like: 1_250 },
  ];
  assert.deepEqual(verdicts(rows, "full", 1_000_000), [
    "Words, 1,000,000 documents, the full image: `standard-4` is the smallest size measured with a p95 within 500 ms.",
    "Words, 1,000,000 documents, the full image: `standard-2` is the smallest size measured with a p95 within 1000 ms.",
    "One image `like`, 1,000,000 documents, the full image: no size measured has a p95 within 1000 ms. The nearest, `standard-4`, is 250 ms over.",
  ]);
  assert.deepEqual(verdicts(rows, "slim", 1_000_000), []);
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
  const { server, stages } = perSearch(before, await (await call("/metrics")).text());
  assert.ok(server > 0 && stages.embed > 0 && stages.words > 0 && stages.vectors > 0);
  assert.ok(stages.rows <= server);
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
