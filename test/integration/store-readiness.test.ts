import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { waitForJob } from "../../src/portable.ts";
import { keepWarming, startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

it("requires a store probe for keyless readiness", async (t) => {
  const store = new MemoryStore();
  const index = await LocalIndex.open({
    dir: ".",
    fields: {},
    store,
    embedder: new ScriptedEmbedder(),
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    await index.close();
  });
  const url = server.url + "/readyz";
  assert.equal((await fetch(url)).status, 200);
  Object.defineProperty(store, "ready", { value: undefined });
  store.format = async () => {
    throw new Error("unreachable");
  };
  const response = await fetch(url);
  assert.equal(response.status, 503);
  assert.match(
    await response.text(),
    /The index cannot be read where it is kept\. The log says more\./,
  );
});

it("is not ready on an index of other embedders, and takes a rebuild", async (t) => {
  const dir = await tempDir("other-embedder");
  cleanupLast(t, dir);
  const built = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder() });
  await built.put({ id: "a", markdown: "A red lantern." });
  await built.close();
  const other = await LocalIndex.open({
    dir,
    collection: "other",
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => other.close());
  await other.put({ id: "b", markdown: "A green gate." });
  const embedder = Object.assign(new ScriptedEmbedder(), { revision: "2" });
  const server = await startServer({ store: { dir }, embedder, keys });
  t.after(() => server.close());
  const ready = async () => (await fetch(server.url + "/readyz")).status;
  await assert.rejects(server.warm(), { code: "embedder_changed" });
  assert.equal(await ready(), 503);

  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  await assert.rejects(client.find({ words: "lantern" }), { code: "embedder_changed" });
  const text = "A red lantern.";
  const sha256 = sha256Hex(text);
  const queued = await client.sync({
    rebuild: true,
    documents: [
      {
        id: "a",
        uri: "doc:a",
        version: "1",
        content: { sha256, views: [{ view: "text", kind: "text", sha256, text }] },
      },
    ],
  });
  if ("job" in queued) await waitForJob(client, queued.job);
  assert.equal(await ready(), 200);
  assert.equal((await client.find({ words: "lantern" })).hits[0]?.id, "a");
  // The other collection still has its tables, and its searches work.
  assert.equal(await other.ready(), true);
  assert.equal((await other.find({ words: "gate" })).hits[0]?.id, "b");
});

it("tries again when its models do not load, then goes on with a waiting job", async (t) => {
  const dir = await tempDir("warm-again");
  cleanupLast(t, dir);
  const settings = { dir, fields: {}, embedder: new ScriptedEmbedder() };
  const index = await LocalIndex.open(settings);
  await index.put({ id: "first", markdown: "A green gate." });
  const jobs = await index.queue();
  await jobs.submit({ documents: { id: "a", markdown: "A red lantern." } });
  await index.close();
  const reopened = await LocalIndex.open(settings);
  let fails = 1;
  const warm = reopened.warm.bind(reopened);
  t.mock.method(reopened, "warm", async () => {
    if (fails--) throw new Error("no model yet");
    return warm();
  });
  const server = await startServer({ indexes: [reopened], keys });
  t.after(async () => {
    await server.close();
    await reopened.close();
  });
  const said: string[] = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // Refresh the server's named import from node:timers/promises.
  syncBuiltinESMExports();
  try {
    await keepWarming(
      server,
      (reason) => {
        said.push(reason);
        // keepWarming schedules the pause after reporting the failure.
        setImmediate(() => t.mock.timers.tick(1000));
      },
      new AbortController().signal,
    );
  } finally {
    t.mock.timers.reset();
    syncBuiltinESMExports();
  }
  assert.deepEqual(said, ["no model yet"]);
  // No request has reached the server.
  await until(async () => (await reopened.status()).documents === 2);
});
