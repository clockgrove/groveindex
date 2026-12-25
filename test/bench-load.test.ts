import assert from "node:assert/strict";
import { test } from "node:test";
import { loaded, stepsOf } from "../bench/container/proof.ts";
import { load, tooSlow } from "../bench/container/restart.ts";
import { GroveIndexClient } from "../src/client.ts";
import { createMetricsKey } from "../src/keys.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder } from "./helpers/source.ts";

test("the load bench says where the time of a job of 100 goes, step by step, and times a load", async (t) => {
  const dir = await tempDir("bench-load");
  cleanupLast(t, dir);
  const embedder = new CountingEmbedder();
  const scraper = createMetricsKey();
  const server = await startServer({
    store: { dir },
    embedder,
    keys,
    metricsKeys: [scraper.entry],
    log: () => {},
  });
  t.after(() => server.close());
  const client = new GroveIndexClient({ url: server.url, key: bearer });
  const metrics = async () => {
    const headers = { authorization: `Bearer ${scraper.secret}` };
    return (await fetch(`${server.url}/metrics`, { headers })).text();
  };
  const lines: string[] = [];
  const said = await loaded({ client, metrics, log: (line) => lines.push(line) }, 100, 100);
  assert.match(said, /^Load: 100 notes, submitted after /);
  const row = (step: string) => {
    const line = lines.find((line) => line.startsWith(`| ${step}`));
    assert.ok(line, step);
    const [times, seconds, each] = line.split("|").slice(2, 5).map(Number);
    return { times: times!, seconds: seconds!, each: each! };
  };
  assert.equal(row("Reading").times, 100);
  for (const step of [
    "Embedding",
    "Writing the vector",
    "Commits",
    "Waiting",
    "Taking",
    "Writing the ledger",
  ])
    assert.ok(row(step).times > 0, step);
  // This server has no copy in a bucket.
  assert.equal(row("Publishing").times, 0);
  assert.ok(row("Upkeep").times >= 0);

  // Nothing of the job before is in the vector cache for the documents that are timed.
  embedder.reset();
  const { line, tookMs } = await load(
    client,
    20,
    () => {},
    async () => "",
  );
  assert.match(line, /^Load: 20 notes of one sentence in \d+\.\d min, \d+ ms for each\.$/);
  assert.ok(tookMs > 0);
  assert.equal(embedder.texts, 20);
  assert.equal((await client.status()).documents, 120);
});

const running = (upkeep: number) => [
  `groveindex_ingest_stage_running{stage="upkeep"} ${upkeep}`,
  'groveindex_ingest_stage_running{stage="copy"} 0',
];

test("the steps wait for an upkeep that is at work, and say when it was not over", async () => {
  const start = Date.now();
  /** A server that commits at once, and whose upkeep of 5 seconds is over after `upkeepMs`. */
  const server = (upkeepMs: number) => {
    const over = () => Number(Date.now() - start >= upkeepMs);
    let commits = 0;
    const status = { job: "j", outcome: "committed" };
    return {
      client: {
        submit: async () => status,
        job: async () => status,
      } as unknown as GroveIndexClient,
      metrics: async () =>
        [
          `groveindex_ingest_stage_duration_seconds_count{stage="commit"} ${commits++}`,
          `groveindex_ingest_stage_duration_seconds_count{stage="upkeep"} ${over()}`,
          `groveindex_ingest_stage_duration_seconds_sum{stage="upkeep"} ${5 * over()}`,
          ...running(1 - over()),
        ].join("\n"),
    };
  };
  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  // It takes far longer than the time without news that ends the wait.
  assert.doesNotMatch(await loaded({ ...server(500), log }, 100, 50), /Incomplete/);
  assert.ok(lines.includes("| Upkeep, beside it | 1 | 5.00 | 50.0 |"), lines.join("\n"));
  lines.length = 0;
  const said = await loaded({ ...server(60_000), log }, 100, 50, 200);
  assert.match(said, /Incomplete: not over, and not timed: upkeep\.$/);
  assert.ok(lines.some((line) => line.startsWith("| Upkeep, beside it: INCOMPLETE")));
});

test("the table gives what the job added, for each document", () => {
  const text = (count: number, sum: number) =>
    ["commit", "embed"]
      .flatMap((stage) => [
        `groveindex_ingest_stage_duration_seconds_count{stage="${stage}"} ${count}`,
        `groveindex_ingest_stage_duration_seconds_sum{stage="${stage}"} ${sum}`,
      ])
      .concat(running(0))
      .join("\n");
  const table = stepsOf(text(2, 1), text(5, 4), 100);
  assert.ok(table.includes("| Embedding | 3 | 3.00 | 30.0 |"), table.join("\n"));
  assert.throws(() => stepsOf(text(2, 1), text(2, 1), 100), /no commit/);
});

test("a load of 10,000 documents fails above 10 minutes, and any other load has no limit", () => {
  const minute = 60_000;
  const agreed = { documents: 10_000, size: "standard-2", image: "full" };
  assert.equal(tooSlow(agreed, 10 * minute), undefined);
  assert.match(tooSlow(agreed, 10.5 * minute)!, /took 10\.5 min, over the agreed 10\.0/);
  for (const other of [
    { documents: 1_000 },
    { documents: 20_000 },
    { size: "basic" },
    { image: "slim" },
  ])
    assert.equal(tooSlow({ ...agreed, ...other }, 90 * minute), undefined);
});
