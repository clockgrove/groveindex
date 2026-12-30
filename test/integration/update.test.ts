/** An update of a server on one folder, with the servers as real processes. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { startTraffic } from "../../scripts/traffic.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer, configFile } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const timeout = 300_000;
const ready = async (url: string) => (await fetch(`${url}/readyz`)).status === 200;

/** A client whose requests go to the server that has the traffic, as through the recipe's proxy. */
async function updated(t: TestContext) {
  const dir = await tempDir("update");
  cleanupLast(t, dir);
  const start = () => serveProcess(t, ["--index", dir], {});
  const first = await start();
  await until(() => ready(first.url));
  let to = first.url;
  const open = new Map<string, number>();
  const client = new GroveIndexClient({
    url: first.url,
    key: bearer,
    retries: 0,
    fetch: async (url, init) => {
      const at = to;
      open.set(at, (open.get(at) ?? 0) + 1);
      try {
        return await fetch(String(url).replace(first.url, at), init);
      } finally {
        open.set(at, open.get(at)! - 1);
      }
    },
  });
  return {
    dir,
    first,
    start,
    client,
    /** Gives the traffic to another server, and resolves once this one has answered all it got. */
    async switchTo(url: string) {
      const before = to;
      to = url;
      await until(async () => open.get(before) === 0);
    },
  };
}

test("an update on one folder fails no search and loses no save", { timeout }, async (t) => {
  const { first, start, client, switchTo } = await updated(t);
  const traffic = await startTraffic(client);
  await traffic.queueJob();
  const next = await start();
  await until(() => ready(next.url));
  await traffic.queueJob();
  await switchTo(next.url);
  first.child.kill();
  const [code] = await first.closed;
  if (process.platform !== "win32") assert.equal(code, 0);
  const { searches, saves } = traffic.counts();
  await until(async () => traffic.counts().searches > searches && traffic.counts().saves > saves);
  t.diagnostic(await traffic.stop());
});

test("a new version that never becomes ready changes nothing", { timeout }, async (t) => {
  const { dir, client } = await updated(t);
  const traffic = await startTraffic(client);
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../helpers/never-ready.ts"), dir, await configFile()],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  const lines: string[] = [];
  createInterface(child.stdout).on("line", (line) => lines.push(line));
  // Work waits when the new version opens the folder. It could only fail it.
  for (let jobs = 0; jobs < 3; jobs++) await traffic.queueJob();
  await until(async () => lines.length > 0);
  const { url } = JSON.parse(lines[0]!) as { url: string };
  await until(async () => traffic.counts().saves > 10);
  assert.equal(await ready(url), false);
  t.diagnostic(await traffic.stop());
  // It did no step of a job: after its address it printed only why the probe found it not ready.
  assert.deepEqual(
    lines.slice(1).map((line) => JSON.parse(line).event),
    ["unready"],
    lines[1],
  );
});
