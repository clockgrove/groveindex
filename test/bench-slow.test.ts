import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { load } from "../bench/container/restart.ts";
import { slowest } from "../bench/container/slow.ts";
import { GroveIndexClient } from "../src/client.ts";
import { createMetricsKey } from "../src/keys.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder } from "./helpers/source.ts";

async function served(t: TestContext) {
  const dir = await tempDir("bench-slow");
  cleanupLast(t, dir);
  const scraper = createMetricsKey();
  const logged: string[] = [];
  const server = await startServer({
    store: { dir },
    embedder: new CountingEmbedder(),
    keys,
    metricsKeys: [scraper.entry],
    log: (line) => logged.push(line),
  });
  t.after(() => server.close());
  const metrics = async () => {
    const headers = { authorization: `Bearer ${scraper.secret}` };
    return (await fetch(`${server.url}/metrics`, { headers })).text();
  };
  return { client: new GroveIndexClient({ url: server.url, key: bearer }), metrics, logged };
}

test("the load says where the time of its last documents went, and what ran beside its slowest jobs", {
  timeout: 300_000,
}, async (t) => {
  const { client, metrics, logged } = await served(t);
  const lines: string[] = [];
  const { line } = await load(
    client,
    450,
    (line) => lines.push(line),
    async () => "",
    { metrics, work: async () => logged.join("\n"), stillMs: 100, last: 250 },
  );
  assert.match(line, /^Load: 450 notes /);
  assert.ok(
    lines.includes("\nWhere the time of the last 250 documents went. The steps overlap:\n"),
  );
  // The first job of 200 ends where these begin, so none of it is counted.
  const read = lines.find((line) => line.startsWith("| Reading and converting |"));
  assert.equal(Number(read?.split("|")[2]), 250, read);
  const from = lines.findIndex((line) => line.startsWith("\nThe slowest jobs"));
  const jobs = lines.slice(from).filter((line) => line.startsWith("Documents "));
  assert.equal(jobs.length, 3);
  const beside = lines.slice(from).filter((line) => line.startsWith('  {"time"'));
  assert.ok(beside.length > 0 && beside.every((line) => line.includes('"event":"upkeep"')));
});

test("the slowest saves come first, each with the upkeeps and publishes that ran beside it", () => {
  const at = (second: number) => Date.UTC(2026, 0, 5, 9, 0, second);
  const line = (event: string, end: number, seconds: number) =>
    JSON.stringify({ time: new Date(at(end)), event, latencyMs: seconds * 1000 });
  const upkeep = line("upkeep", 20, 12);
  const publish = line("publish", 40, 3);
  const log = ["gidx serves", upkeep, line("request", 12, 9), publish, '{"time":"2026'].join("\n");
  const saves = [
    { what: "A", at: at(5), ms: 1_000 },
    { what: "B", at: at(12), ms: 9_000 },
    { what: "C", at: at(38), ms: 2_000 },
    { what: "D", at: at(50), ms: 100 },
  ];
  assert.deepEqual(slowest(saves, log, 3), [
    "B in 9000 ms, answered at 2026-01-05T09:00:12.000Z",
    `  ${upkeep}`,
    "C in 2000 ms, answered at 2026-01-05T09:00:38.000Z",
    `  ${publish}`,
    "A in 1000 ms, answered at 2026-01-05T09:00:05.000Z",
    "  Beside it: nothing logged.",
  ]);
});
