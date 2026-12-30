import assert from "node:assert/strict";
import { watch as watchFiles } from "node:fs";
import { test } from "node:test";
import { note, untilUnlocked } from "../../bench/container/expected.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { killedAgainAndAgain, killedAt, killedInJob } from "../helpers/killed-server.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

test("a killed server on a folder loses nothing it answered", { timeout: 600_000 }, async (t) => {
  const dir = await tempDir("killed");
  cleanupLast(t, dir);
  await killedAgainAndAgain(t, 12, [0, 1_500], ["--index", dir], {});
});

test("a server killed inside a job it accepted loses none of its documents", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("killed-in-job");
  cleanupLast(t, dir);
  await killedInJob(async () => {
    const { url, child, closed } = await serveProcess(t, ["--index", dir], {});
    const kill = async () => {
      child.kill("SIGKILL");
      await closed;
    };
    return { client: new GroveIndexClient({ url, key: bearer }), kill };
  });
});

test("a server on a folder killed in an index build or a removal recovers", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("killed-at");
  cleanupLast(t, dir);
  await killedAt(t, ["--index", dir], {}, (seen) => {
    const watcher = watchFiles(dir, { recursive: true }, (_event, path) =>
      seen(`/${path?.replaceAll("\\", "/")}/`),
    );
    return () => watcher.close();
  });
});

test("a search always finds a document that is being replaced", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("replaced");
  cleanupLast(t, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => index.close());
  await index.put(note("note-0", 1));
  let writing = true;
  const writes = (async () => {
    for (let version = 2; version <= 10; version++) await index.put(note("note-0", version));
  })().finally(() => {
    writing = false;
  });
  let searches = 0;
  for (; writing; searches++) {
    const { hits } = await index.find({ words: "lantern", mode: "keyword" });
    assert.deepEqual(
      hits.map(({ id }) => id),
      ["note-0"],
    );
  }
  await writes;
  assert.ok(searches > 5);
});

test("a killed server never commits a version that a later one replaced", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("killed-held");
  cleanupLast(t, dir);
  const start = async () => {
    const server = await serveProcess(t, ["--index", dir, "--collection", "a"], {});
    const remote = new GroveIndexClient({ url: server.url, collection: "a", key: bearer });
    return { ...server, remote };
  };
  const submitted = async (remote: GroveIndexClient, text: string) => {
    const documents = { id: "doc", markdown: `lantern ${text}` };
    const { job } = await untilUnlocked(() => remote.submit({ documents }));
    assert.equal((await untilUnlocked(() => remote.controlJob(job, "pause"))).committed, 0);
    return job;
  };
  const first = await start();
  const earlier = await submitted(first.remote, "public");
  const later = await submitted(first.remote, "private");
  // The ledger has replaced the earlier one at once.
  const waits = (remote: GroveIndexClient) =>
    until(async () => (await remote.job(earlier)).superseded === 1, 120_000);
  await untilUnlocked(() => first.remote.controlJob(earlier, "resume"));
  await waits(first.remote);
  first.child.kill("SIGKILL");
  await first.closed;

  const { remote } = await start();
  await waits(remote);
  assert.equal((await remote.status()).documents, 0);
  await untilUnlocked(() => remote.controlJob(later, "resume"));
  for (const job of [later, earlier])
    await until(async () => (await remote.job(job)).outcome !== "running", 120_000);
  const { committed, superseded } = await remote.job(earlier);
  assert.deepEqual([committed, superseded], [0, 1]);
  const { hits } = await remote.find({ words: "lantern", mode: "keyword" });
  assert.deepEqual(
    hits.map(({ text }) => text?.trim()),
    ["lantern private"],
  );
});
