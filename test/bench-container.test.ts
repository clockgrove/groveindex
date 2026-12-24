import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { pathToFileURL } from "node:url";
import { PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { build, restore } from "../bench/container/build.ts";
import { blended, collection, queries, sentences } from "../bench/container/collection.ts";
import {
  bucketRead,
  percentile,
  perSearch,
  redacted,
  remove,
  serverConfig,
  smallest,
} from "../bench/container/run.ts";
import driver, { type DriverEnv, type Timings } from "../bench/container/src/index.ts";
import { cosine } from "../src/embedder.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "../src/keys.ts";
import type { LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { SURFACE_FIELDS } from "../src/surface.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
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

it("builds a collection once, with three texts for every two images", async () => {
  const documents = await collection(100, lines).list();
  assert.equal(documents.filter((d) => d.id.startsWith("text-")).length, 60);
  const store = { uri: pathToFileURL(join(dir, "store")).href };
  const spaces = [new ScriptedEmbedder()];
  assert.equal(await build({ store, spaces, documents: 100 }), true);
  assert.equal(await build({ store, spaces, documents: 100 }), false);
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
    { image: "full" as const, size: "standard-2", words: 200, like: 600 },
    { image: "full" as const, size: "standard-3", words: 150, like: 500 },
  ];
  assert.equal(smallest(rows, "full"), "standard-3");
  assert.equal(smallest(rows, "slim"), undefined);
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
  assert.equal(config.vars.GROVEINDEX_STORE_REGION, "auto");
});

it("removes the server's container and both Workers, and says what it could not", async () => {
  const calls: string[] = [];
  const wrangler = (args: string[]) => {
    calls.push(args.slice(0, 3).join(" "));
    if (args[1] === "images") {
      if (args[3]?.endsWith("wrangler-b"))
        throw new Error("Failed to delete wrangler-b (digest: sha256:1): 404");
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
  const uri = pathToFileURL(join(dir, "served")).href;
  const spaces = [new ScriptedEmbedder(), new ScriptedAudioEmbedder()];
  await build({ store: { uri }, spaces, documents: 50 });
  const api = createKey({ scope: "read", label: "" });
  const writer = createKey({ scope: "write", label: "" });
  const signing = createSigningKeyPair({ maxTokenLifetimeS: 300 });
  const metrics = createMetricsKey();
  const { url } = await serveEnv(t, {
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_STORE: uri,
    GROVEINDEX_PORT: "0",
    GROVEINDEX_CONFIG_JSON: JSON.stringify({
      keys: [api.entry, writer.entry],
      signingKeys: [signing.entry],
      tokenLifetimeCeilingS: 300,
      metricsKeys: [metrics.entry],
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
        kill: async () => {},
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
  };
  assert.ok(added.put > 0 && added.found >= added.put);
  const removed = await (await call("/remove", { ids: ["bench-added-0"] })).json();
  assert.equal((removed as { removed: number }).removed, 1);
  env.SIGNING_KEY_ID = "unknown";
  const refused = await call("/find", { queries: [{ words: "x" }], concurrency: 1, retries: 0 });
  assert.match(
    ((await refused.json()) as Timings).errors[0]!,
    /^unauthorized: .* The server's clock is -?[\d.]+ s ahead\.$/,
  );
  assert.match(await (await call("/metrics")).text(), /groveindex_find_store_requests/);
});

it("restores a collection built in a folder into a bucket, where it is searched and written", async (t) => {
  const { bucket, endpoint, region, credentials } = await startConditionalS3(t);
  const folder = join(dir, "restored");
  await build({ store: { dir: folder }, spaces: [new ScriptedEmbedder()], documents: 50 });
  const client = new S3Client({ endpoint, region, credentials, forcePathStyle: true });
  t.after(() => client.destroy());
  await client.send(new PutObjectCommand({ Bucket: bucket, Key: "index/stale", Body: "old" }));
  assert.ok((await restore(folder, client, bucket, "index")) > 5);
  const index = await openIndex({
    backend: "local",
    dir: join(dir, "restored-work"),
    fields: SURFACE_FIELDS,
    embedder: new ScriptedEmbedder(),
    store: withServerHttp({
      uri: `s3://${bucket}/index`,
      options: { endpoint, region },
      env: { KEY: credentials.accessKeyId, SECRET: credentials.secretAccessKey },
      credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    }) as LocalIndexOptions["store"],
  });
  t.after(() => index.close?.());
  assert.equal((await index.list({ limit: 1000 })).documents.length, 50);
  assert.ok((await index.find(queries("words", 1, lines)[0]!)).hits.length > 0);
  await index.put({ id: "after", markdown: "a quillon ferry" });
  const { hits } = await index.find({ words: "quillon", mode: "keyword" });
  assert.deepEqual(
    hits.map(({ id }) => id),
    ["after"],
  );
});

it("the median bucket read is taken from the server's histogram", () => {
  const line = (client: string, le: string, n: number, operation = "get") =>
    `groveindex_store_request_duration_seconds_bucket{operation="${operation}",client="${client}",le="${le}"} ${n}`;
  const metrics = [
    ...[line("tables", "0.05", 20), line("tables", "0.1", 80), line("tables", "+Inf", 80)],
    line("control", "0.05", 900),
    line("tables", "0.05", 900, "put"),
  ].join("\n");
  assert.equal(bucketRead(metrics), 67);
  assert.equal(bucketRead(""), undefined);
});
