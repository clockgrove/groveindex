import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { HeadObjectCommand } from "@aws-sdk/client-s3";
import type { Queued } from "../../src/contract/jobs.ts";
import { copyBucket } from "../../src/folder-copy.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "../../src/keys.ts";
import type { StoreSpec } from "../../src/open-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { type Failure } from "../../src/telemetry.ts";
import { LocalIndex } from "../../src/local.ts";
import { mintToken } from "../../src/token.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { bearer, keys } from "../helpers/access.ts";
import { until } from "../helpers/until.ts";

type Line = Record<string, unknown> & {
  usage: Record<string, number>;
  storeRequests: Record<string, number>;
};
type Samples = Map<string, number>;

/** Reads OpenMetrics text strictly enough to catch a malformed exposition. */
function parse(text: string): Samples {
  assert.ok(text.endsWith("# EOF\n"));
  const types = new Map<string, string>();
  const samples: Samples = new Map();
  let family = "";
  for (const line of text.slice(0, -"# EOF\n".length).trimEnd().split("\n")) {
    const type = /^# TYPE (\w+) (counter|gauge|histogram|info)$/.exec(line);
    if (type) {
      family = type[1]!;
      assert.ok(!types.has(family), `one block for ${family}`);
      types.set(family, type[2]!);
      continue;
    }
    if (/^# (UNIT|HELP) /.test(line)) {
      assert.equal(line.split(" ")[2], family);
      continue;
    }
    const sample =
      /^(\w+)(\{(?:\w+="(?:[^"\\\n]|\\.)*",?)*\})? (-?\d+(?:\.\d+)?(?:e[+-]\d+)?)$/.exec(line);
    assert.ok(sample, `a sample: ${line}`);
    const suffix = sample[1]!.slice(family.length);
    const allowed = {
      counter: ["_total"],
      gauge: [""],
      histogram: ["_bucket", "_count", "_sum"],
      info: ["_info"],
    }[types.get(family) as "counter"];
    assert.ok(sample[1]!.startsWith(family) && allowed.includes(suffix), line);
    const key = sample[1]! + (sample[2] ?? "");
    assert.ok(!samples.has(key), `once: ${key}`);
    samples.set(key, Number(sample[3]));
  }
  return samples;
}

async function served(t: TestContext, store: StoreSpec) {
  const reader = createKey({ scope: "read", label: "reader" });
  const signer = createSigningKeyPair({ maxTokenLifetimeS: 300 });
  const metrics = createMetricsKey({ label: "scraper" });
  const now = Math.floor(Date.now() / 1000);
  const token = await mintToken({
    privateKey: signer.secret,
    keyId: signer.entry.keyId,
    expiresAt: now + 290,
    sub: "user-7",
    jti: "token-9",
  });
  const lines: string[] = [];
  const server = await startServer({
    store,
    collection: "a",
    embedder: new ScriptedEmbedder(),
    keys: [...keys, reader.entry],
    signingKeys: [signer.entry],
    tokenLifetimeCeilingS: 300,
    metricsKeys: [metrics.entry],
    log: (line) => lines.push(line),
  });
  const close = () => (closing ??= server.close());
  let closing: Promise<void> | undefined;
  t.after(close);
  const call = (path: string, body?: unknown, key = bearer) =>
    fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: key ? { authorization: `Bearer ${key}` } : {},
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  const logged = () => lines.map((line) => JSON.parse(line) as Line);
  return { server, close, call, lines, logged, reader, signer, metrics, token };
}

it("logs one line for each request, naming the caller and its use but none of the content", async (t) => {
  const dir = await tempDir("telemetry");
  cleanupLast(t, dir);
  const { call, lines, logged, reader, signer, token, metrics } = await served(t, { dir });
  const last = () => logged().at(-1)!;

  const put = await call("/v1/collections/a/put", {
    documents: [
      { id: "secret-id-1", markdown: "a quiet cobalt harbour" },
      { id: "secret-id-2", markdown: "an amber hillside" },
    ],
  });
  assert.equal(put.status, 200);
  assert.equal(last().operation, "put");
  assert.equal(last().usage.documents, 2);
  assert.ok(last().usage.texts! >= 2);
  assert.equal(last().requestId, put.headers.get("x-request-id"));
  assert.equal(last().keyId, keys[0]!.keyId);

  await call("/v1/collections/a/find", { words: "cobalt harbour" }, reader.secret);
  assert.deepEqual(last().usage, { queries: 1, texts: 1 });
  assert.equal(last().hits, 2);
  assert.equal(last().keyId, reader.entry.keyId);
  assert.equal(last().outcome, "ok");
  assert.ok((last().latencyMs as number) >= 0);

  await call("/v1/collections/a/find", { words: "cobalt harbour" }, token);
  const { kid, sub, jti, keyId, tenant, collection } = last();
  assert.deepEqual(
    { kid, sub, jti, keyId, tenant, collection },
    {
      kid: signer.entry.keyId,
      sub: "user-7",
      jti: "token-9",
      keyId: undefined,
      tenant: "default",
      collection: "a",
    },
  );

  for (const [path, body, key, outcome] of [
    ["/v1/collections/a/find", { words: "cobalt" }, "gidx_default_nobody_cobalt", "unauthorized"],
    ["/v1/collections/a/put", { documents: [] }, reader.secret, "forbidden"],
    ["/v1/collections/cobalt/find", { words: "cobalt" }, bearer, "not_found"],
    ["/v1/cobalt/amber", {}, bearer, "not_found"],
    ["/v1/collections/a/find", { words: "cobalt", limit: "cobalt" }, bearer, "invalid_input"],
  ] as const) {
    const before = lines.length;
    await call(path, body, key);
    assert.equal(lines.length, before + 1, path);
    assert.equal(last().outcome, outcome, path);
  }

  const { job } = (await (
    await call("/v1/collections/a/put", {
      job: true,
      documents: [{ id: "secret-id-3", markdown: "a cobalt lantern" }],
    })
  ).json()) as Queued;
  while (!logged().some((line) => line.event === "step" && line.usage.documents))
    await new Promise((resolve) => setTimeout(resolve, 20));
  const steps = logged().filter((line) => line.event === "step");
  assert.ok(steps.every((line) => (line.job as string) === job));
  assert.equal(
    steps.reduce((sum, line) => sum + (line.usage.texts ?? 0), 0),
    1,
  );
  assert.ok(steps.some((line) => (line.computeS as number) >= 0));

  const scraped = parse(await (await call("/metrics", undefined, metrics.secret)).text());
  // All three are written: the two documents put directly, and the job's one.
  assert.equal(scraped.get('groveindex_ingest_items{state="queued"}'), 0);
  assert.equal(scraped.get('groveindex_ingest_items{state="failed"}'), 0);
  assert.equal(scraped.get("groveindex_ingest_staging_bytes"), 0);
  assert.equal(scraped.get("groveindex_ingest_commit_lag_seconds_count"), 1);
  assert.ok(scraped.get("groveindex_ingest_commit_lag_seconds_sum")! < 60);

  const all = lines.join("\n");
  assert.doesNotMatch(all, /cobalt|amber|harbour|hillside|lantern|secret-id/);
  for (const secret of [bearer, reader.secret, token, metrics.secret, signer.secret])
    assert.ok(!all.includes(secret));
});

it("opens /metrics to a metrics credential alone", async (t) => {
  const dir = await tempDir("telemetry");
  cleanupLast(t, dir);
  const { call, reader, token, metrics } = await served(t, { dir });
  for (const key of ["", bearer, reader.secret, token, `${metrics.secret}0`])
    assert.equal((await call("/metrics", undefined, key)).status, 401);
  assert.equal((await call("/v1/collections", undefined, metrics.secret)).status, 401);

  await call("/v1/collections/a/put", { documents: { id: "one", markdown: "a cobalt harbour" } });
  await call("/v1/collections/a/find", { words: "cobalt" });
  const response = await call("/metrics", undefined, metrics.secret);
  assert.match(response.headers.get("content-type")!, /^application\/openmetrics-text; version=1/);
  const text = await response.text();
  assert.doesNotMatch(text, /cobalt/);
  const samples = parse(text);
  for (const [name, value] of [
    ['groveindex_requests_total{operation="find",outcome="ok"}', 1],
    ['groveindex_requests_total{operation="collections",outcome="unauthorized"}', 1],
    ['groveindex_request_duration_seconds_count{operation="put"}', 1],
    ["groveindex_write_queue_depth", 0],
    ['groveindex_ingest_items{state="queued"}', 0],
    ["groveindex_ingest_oldest_item_age_seconds", 0],
    ["groveindex_ingest_staging_bytes", 0],
    ["groveindex_ingest_backpressure_pauses_total", 0],
    ["groveindex_embed_retries_total", 0],
    ["groveindex_store_up", 1],
  ] as const)
    assert.equal(samples.get(name), value, name);
  assert.ok(samples.get('groveindex_embed_duration_seconds_count{input="text"}')! >= 2);
  for (const stage of ["embed", "words", "vectors", "rows", "freshness"])
    assert.ok(
      samples.get(`groveindex_find_stage_duration_seconds_count{stage="${stage}"}`)! >= 1,
      stage,
    );
  const { id } = new ScriptedEmbedder();
  assert.equal(
    samples.get(`groveindex_find_embed_duration_seconds_count{space="${id}"}`),
    1,
    "the put's own embedding is not a search's",
  );
});

it("reports the memory and the caches, and the stages of a find", async (t) => {
  const dir = await tempDir("telemetry");
  cleanupLast(t, dir);
  const { close, call, logged, metrics } = await served(t, { dir });
  const saved = await call("/v1/collections/a/put", {
    documents: { id: "one", markdown: "a cobalt harbour" },
  });
  const steps = saved.headers.get("server-timing")!;
  const stages = ["convert", "read", "room", "turn", "lock", "make", "embed", "ledger"];
  for (const stage of [...stages, "documents", "cache"])
    assert.match(steps, new RegExp(`\\b${stage};dur=\\d`), stage);
  const scrape = async () =>
    parse(await (await call("/metrics", undefined, metrics.secret)).text());
  const found = await call("/v1/collections/a/find", { words: "cobalt" });
  const timing = found.headers.get("server-timing")!;
  assert.match(timing, /^(\w+;dur=[\d.]+, )+total;dur=[\d.]+$/);
  assert.match(timing, /\bwords;dur=/);
  assert.equal(((await found.json()) as { hits: unknown[] }).hits.length, 1);

  await call("/v1/collections/a/put", { job: true, documents: { id: "two", markdown: "amber" } });
  const busy = await scrape();
  assert.ok(busy.get('groveindex_cache_limit_bytes{cache="index"}')! > 0);
  assert.equal(busy.get('groveindex_index_bytes{index="text"}'), 0, "not loaded before `warm`");
  assert.ok(busy.get("process_cpu_seconds_total")! > 0);
  const memory = (kind: string) => busy.get(`groveindex_memory_bytes{kind="${kind}"}`) ?? 0;
  assert.ok(memory("heap_used") > 0 && memory("heap") >= memory("heap_used"));
  if (process.platform === "linux") assert.ok(memory("native") > 0 && memory("files") > 0);
  await close();
  assert.ok(logged().some((line) => line.event === "step"));
});

it("counts where the time of a job goes, by stage, and its upkeep", async (t) => {
  const dir = await tempDir("telemetry-job");
  cleanupLast(t, dir);
  const { call, metrics } = await served(t, { dir });
  const scrape = async () =>
    parse(await (await call("/metrics", undefined, metrics.secret)).text());
  const stage = (samples: Samples, name: string, kind = "count") =>
    samples.get(`groveindex_ingest_stage_duration_seconds_${kind}{stage="${name}"}`) ?? 0;

  // A caller's own save is no step of a job.
  await call("/v1/collections/a/put", { documents: { id: "one", markdown: "a cobalt harbour" } });
  assert.equal(stage(await scrape(), "commit"), 0);

  // More passages than an upkeep leaves outside the text index.
  const markdown = Array.from({ length: 8 }, (_, i) => `# Part ${i}\n\nAn amber line.`).join(
    "\n\n",
  );
  const documents = Array.from({ length: 100 }, (_, i) => ({ id: `n-${i}`, markdown }));
  await call("/v1/collections/a/put", { job: true, documents });
  let samples: Samples = new Map();
  await until(async () => {
    samples = await scrape();
    return (
      samples.get("groveindex_ingest_commit_lag_seconds_count") === documents.length &&
      stage(samples, "upkeep") > 0
    );
  });
  // Its upkeep is over once its time is counted.
  assert.equal(samples.get('groveindex_ingest_stage_running{stage="copy"}'), 0);
  await until(
    async () => (await scrape()).get('groveindex_ingest_stage_running{stage="upkeep"}') === 0,
  );
  assert.equal(stage(samples, "convert"), documents.length);
  assert.equal(stage(samples, "make"), documents.length);
  const steps = samples.get('groveindex_ingest_steps_total{outcome="ok"}');
  assert.equal(stage(samples, "commit"), steps);
  for (const name of ["queue", "embed", "cache", "lock", "read", "room", "documents", "ledger"])
    assert.ok(stage(samples, name) > 0, name);
  // A stage that holds another took at least as long.
  const took = (name: string) => stage(samples, name, "sum");
  // Requests to a model run side by side, so the times of `embed` can add up to more than `make`.
  assert.ok(took("make") >= took("convert"));
  assert.ok(took("commit") >= took("documents"));
});

it("counts each request to the copy's bucket by its operation", async (t) => {
  const dir = await tempDir("telemetry");
  cleanupLast(t, dir);
  const { call, metrics } = await served(t, { dir });
  const asked: string[] = [];
  // Stands in for a bucket: it fails the first request, and the client tries again.
  const bucket = createServer((request, response) => {
    asked.push(request.method!);
    response.writeHead(asked.length === 1 ? 500 : 200).end();
  });
  bucket.listen(0, "127.0.0.1");
  await once(bucket, "listening");
  t.after(() => bucket.close());
  const { port } = bucket.address() as AddressInfo;
  const copy = copyBucket({
    uri: "s3://a/b",
    options: { endpoint: `http://127.0.0.1:${port}`, region: "auto" },
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "KEY" },
    env: { ID: "a", KEY: "b" },
  });
  t.after(() => copy.close());
  await copy.client.send(new HeadObjectCommand(copy.target("current")));
  assert.deepEqual(asked, ["HEAD", "HEAD"]);
  await call("/v1/collections/a/find", { words: "cobalt" });
  const samples = parse(await (await call("/metrics", undefined, metrics.secret)).text());
  assert.equal(samples.get('groveindex_copy_requests_total{operation="HeadObject"}'), 2);
});

it("logs where an unexpected error was thrown, without its message", async (t) => {
  const dir = await tempDir("telemetry-failure");
  cleanupLast(t, dir);
  t.mock.method(LocalIndex.prototype, "outliers", async () => {
    throw new TypeError("lantern\n    at lantern (/lantern.ts:1:1)", {
      cause: new Error("lance error: LanceError(IO): lantern"),
    });
  });
  const { call, lines, logged } = await served(t, { dir });
  const response = await call("/v1/collections/a/outliers", { ids: ["lantern"] });
  assert.equal(response.status, 500);
  const { failure } = logged().at(-1)! as unknown as { failure: Failure };
  assert.equal(failure.error, "TypeError");
  assert.equal(failure.cause!.kind, "IO");
  assert.match(failure.at[0]!, /server-telemetry\.test\.ts:\d+:\d+/);
  assert.ok(!lines.at(-1)!.includes("lantern"));
});
