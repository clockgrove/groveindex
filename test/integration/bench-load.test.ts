import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { loaded, stepsOf } from "../../bench/container/proof.ts";
import { load, tooSlow } from "../../bench/container/restart.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { createMetricsKey } from "../../src/keys.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";
import { within } from "../helpers/until.ts";

async function served(t: TestContext) {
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
  const held = Promise.withResolvers<void>();
  t.after(() => {
    // A failed assertion must not leave the server waiting for an upkeep as it closes.
    held.resolve();
    return server.close();
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer });
  const metrics = async () => {
    const headers = { authorization: `Bearer ${scraper.secret}` };
    return (await fetch(`${server.url}/metrics`, { headers })).text();
  };
  return { dir, embedder, client, metrics, held };
}

test("the load bench says where the time of a job of 100 goes, step by step, and times a load", async (t) => {
  const { embedder, client, metrics } = await served(t);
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

/**
 * Holds the next upkeep of a folder's tables in its merge, beside which jobs go on. `begun` resolves
 * once it is there, and it goes on after `until`.
 */
async function holdUpkeep(t: TestContext, dir: string, until: Promise<void>) {
  const begun = Promise.withResolvers<void>();
  const db = await lancedb.connect(dir);
  const [name] = await db.tableNames();
  const table = await db.openTable(name!);
  const tables = Object.getPrototypeOf(table) as typeof table;
  table.close();
  const { optimize } = tables;
  const held = t.mock.method(tables, "optimize", async function (this: typeof table, ...args) {
    // The first upkeep of a server deletes under the step lock, and a job would wait for that.
    if (args[0]?.deleteUnverified) return optimize.apply(this, args);
    held.mock.restore();
    begun.resolve();
    await until;
    return optimize.apply(this, args);
  } as typeof optimize);
  return { begun: begun.promise };
}

test("the steps wait for a server's upkeep that is at work, and say when it was not over", {
  timeout: 120_000,
}, async (t) => {
  const { dir, client, metrics, held } = await served(t);
  await client.put({ id: "first", markdown: "A cobalt harbour." });
  const upkeep = await holdUpkeep(t, dir, held.promise);
  // More passages than an upkeep leaves outside the text index.
  const markdown = Array.from({ length: 8 }, (_, i) => `# Part ${i}\n\nAn amber line.`).join(
    "\n\n",
  );
  await client.submit({
    documents: Array.from({ length: 100 }, (_, i) => ({ id: `n-${i}`, markdown })),
  });
  await within(upkeep.begun, "an upkeep at work");
  const begun = performance.now();

  const lines: string[] = [];
  const log = (line: string) => lines.push(line);
  const upkeeps = () => lines.find((line) => line.startsWith("| Upkeep, beside it"))!;
  const cut = await loaded({ client, metrics, log }, 100, 50, 500);
  assert.match(cut, /Incomplete: not over, and not timed: upkeep\.$/);
  assert.match(upkeeps(), /INCOMPLETE/);

  // It goes on for far longer than the time without news that ends the wait.
  lines.length = 0;
  let before: string | undefined;
  let after = "";
  let looks = 0;
  let heldMs = 0;
  const watched = async () => {
    after = await metrics();
    // `loaded` looks for the first time before it submits its job.
    before ??= after;
    if (++looks === 20) {
      heldMs = performance.now() - begun;
      held.resolve();
    }
    return after;
  };
  const whole = await loaded({ client, metrics: watched, log }, 101, 50);
  assert.ok(looks > 20, `${looks} looks`);
  assert.doesNotMatch(whole, /Incomplete/);
  const [, name, times, seconds, each] = upkeeps().split("|");
  assert.equal(name!.trim(), "Upkeep, beside it");
  const histogram = (text: string, kind: "count" | "sum") => {
    const sample = `groveindex_ingest_stage_duration_seconds_${kind}{stage="upkeep"} `;
    const line = text.split("\n").find((line) => line.startsWith(sample));
    return Number(line?.slice(sample.length) ?? 0);
  };
  const grew = (kind: "count" | "sum") => histogram(after, kind) - histogram(before!, kind);
  assert.ok(grew("count") > 0, after);
  assert.equal(Number(times), grew("count"));
  // The held upkeep began before the job and was over within it, so all of its time is counted.
  const spent = grew("sum");
  assert.ok(spent >= heldMs / 1000, `${spent} s, held for ${heldMs} ms`);
  // The table rounds to 2 decimals and to 1.
  assert.ok(Math.abs(Number(seconds) - spent) < 0.00501, `${upkeeps()} for ${spent} s`);
  assert.ok(Math.abs(Number(each) - (1000 * spent) / 101) < 0.0501, `${upkeeps()} for ${spent} s`);
  assert.match(after, /^groveindex_ingest_stage_running\{stage="upkeep"\} 0$/m);
});

test("the table gives what the job added, for each document", () => {
  const text = (count: number, sum: number) =>
    ["commit", "embed"]
      .flatMap((stage) => [
        `groveindex_ingest_stage_duration_seconds_count{stage="${stage}"} ${count}`,
        `groveindex_ingest_stage_duration_seconds_sum{stage="${stage}"} ${sum}`,
      ])
      .concat(
        ["upkeep", "copy"].map((stage) => `groveindex_ingest_stage_running{stage="${stage}"} 0`),
      )
      .join("\n");
  const table = stepsOf(text(2, 1), text(5, 4), 100);
  assert.ok(table.includes("| Embedding | 3 | 3.00 | 30.0 |"), table.join("\n"));
  assert.throws(() => stepsOf(text(2, 1), text(2, 1), 100), /no commit/);
});

test("a load of 10,000 documents fails above 10 minutes, and any other load has no limit", () => {
  const minute = 60_000;
  const agreed = { documents: 10_000, size: "standard-4", image: "full" };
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
