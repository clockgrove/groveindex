import assert from "node:assert/strict";
import { test } from "node:test";
import { loaded, stepsOf } from "../bench/container/proof.ts";
import { load, tooSlow } from "../bench/container/restart.ts";
import { GroveIndexClient } from "../src/client.ts";
import { createMetricsKey } from "../src/keys.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

test("the load bench says where the time of a job of 100 goes, step by step, and times a load", async (t) => {
  const dir = await tempDir("bench-load");
  cleanupLast(t, dir);
  const scraper = createMetricsKey();
  const server = await startServer({
    store: { dir },
    embedder: new ScriptedEmbedder(),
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

  const { line, tookMs } = await load(
    client,
    20,
    () => {},
    async () => "",
  );
  assert.match(line, /^Load: 20 notes of one sentence in \d+\.\d min, \d+ ms for each\.$/);
  assert.ok(tookMs > 0);
  assert.equal((await client.status()).documents, 120);
});

test("the table gives what the job added, for each document", () => {
  const text = (count: number, sum: number) =>
    ["commit", "embed"]
      .flatMap((stage) => [
        `groveindex_ingest_stage_duration_seconds_count{stage="${stage}"} ${count}`,
        `groveindex_ingest_stage_duration_seconds_sum{stage="${stage}"} ${sum}`,
      ])
      .join("\n");
  const table = stepsOf(text(2, 1), text(5, 4), 100);
  assert.ok(table.includes("| Embedding | 3 | 3.00 | 30.0 |"), table.join("\n"));
  assert.throws(() => stepsOf(text(2, 1), text(2, 1), 100), /no commit/);
});

test("a load of 10,000 documents fails above 10 minutes, and a shorter one has no limit", () => {
  const minute = 60_000;
  assert.equal(tooSlow(10_000, 10 * minute), undefined);
  assert.match(tooSlow(10_000, 10.5 * minute)!, /took 10\.5 min, over the agreed 10\.0/);
  assert.equal(tooSlow(20_000, 19 * minute), undefined);
  assert.ok(tooSlow(20_000, 21 * minute));
  assert.equal(tooSlow(1_000, 30 * minute), undefined);
});
