import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { load } from "../../bench/container/restart.ts";
import { saySlowest, slowest } from "../../bench/container/slow.ts";
import { failures, work } from "../../bench/container/src/ask.ts";
import worker, { type DriverEnv } from "../../bench/container/src/index.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { createMetricsKey } from "../../src/keys.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";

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

const second = (at: number) => new Date(Date.UTC(2026, 0, 5, 9, 0, at));

test("a save that failed comes before the slowest, and a log that cannot be read is told as that", async () => {
  const saves = [
    { what: "A", at: second(50).getTime(), ms: 9_000 },
    { what: "B", at: second(12).getTime(), ms: 1_000, failed: true },
  ];
  assert.deepEqual(slowest(saves, "", 1), [
    "B failed after 1000 ms, ended at 2026-01-05T09:00:12.000Z",
    "  Beside it: nothing logged.",
  ]);
  const said: string[] = [];
  const unreadable = async () => {
    throw new Error("No such file");
  };
  await saySlowest(saves, unreadable, (line) => said.push(line));
  assert.equal(said.length, 3);
  assert.match(said[0]!, /log could not be read.*No such file/);
  assert.ok(!said.join().includes("nothing logged"));
});

test("a load whose job fails says what ran beside it before it ends", async () => {
  const lines: string[] = [];
  const client = {
    submit: async () => ({ job: "j" }),
    job: async () => ({ outcome: "failed" }),
  } as unknown as GroveIndexClient;
  const publish = () =>
    JSON.stringify({ time: new Date(), event: "publish", latencyMs: 45_000, failed: true });
  await assert.rejects(
    load(
      client,
      10,
      (line) => lines.push(line),
      async () => "",
      { metrics: async () => "", work: async () => publish(), stillMs: 1 },
    ),
    /A job ended failed/,
  );
  const at = lines.findIndex((line) => /^Documents 1 to 10 failed after \d+ ms/.test(line));
  assert.ok(at >= 0, lines.join("\n"));
  assert.match(lines[at + 1]!, /^ {2}\{.*"event":"publish"/);
});

test("the bench's Worker says when a put began and how long it took, also of one that failed", async () => {
  const env = {
    BENCH_KEY: "k",
    WRITE_KEY: "w",
    API: {
      fetch: async () => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return Response.json({ error: { code: "invalid_input", message: "No." } }, { status: 400 });
      },
    },
  } as unknown as DriverEnv;
  const from = Date.now();
  const response = await worker.fetch(
    new Request("http://bench/add", {
      method: "POST",
      headers: { authorization: "Bearer k" },
      body: JSON.stringify({ id: "a" }),
    }),
    env,
  );
  assert.equal(response.status, 200);
  const { began, put, saved, error } = (await response.json()) as Record<string, number | string>;
  assert.ok((began as number) >= from && (began as number) <= Date.now());
  assert.ok((put as number) >= 15);
  assert.equal(saved, false);
  assert.match(error as string, /invalid_input/);
});

test("a server's log that cannot be read is not one without a match", {
  skip: process.platform === "win32" && "needs a POSIX shell",
}, async (t) => {
  const dir = await tempDir("bench-log");
  cleanupLast(t, dir);
  const log = join(dir, "server.log");
  const ask = async (script: string) =>
    (await promisify(execFile)("sh", ["-c", script])).stdout.trim();
  await assert.rejects(ask(work(log)), { code: 2 });
  await writeFile(log, "gidx serves\n");
  assert.equal(await ask(work(log)), "");
  const [upkeep, failure] = ['{"event":"upkeep"}', '{"event":"request","failure":{}}'];
  await writeFile(log, `gidx serves\n${upkeep}\n${failure}\n`);
  assert.equal(await ask(work(log)), upkeep);
  assert.equal(await ask(failures(log)), failure);
});

test("a slow patch lists only the work that overlapped it within one upkeep", () => {
  const build = {
    kind: "indexes",
    table: "documents_a",
    column: "vec_a",
    startedAt: 1000,
    latencyMs: 5000,
  };
  const merge = { kind: "merge", table: "documents_a", startedAt: 6000, latencyMs: 2000 };
  const upkeep = { time: new Date(8000), event: "upkeep", latencyMs: 7500, work: [build, merge] };
  assert.deepEqual(slowest([{ what: "Patch 3", at: 4500, ms: 1000 }], JSON.stringify(upkeep)), [
    "Patch 3 in 1000 ms, answered at 1970-01-01T00:00:04.500Z",
    `  ${JSON.stringify({ ...upkeep, work: [build] })}`,
  ]);
});
