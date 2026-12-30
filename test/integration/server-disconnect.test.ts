import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { it } from "node:test";
import { createMetricsKey } from "../../src/keys.ts";
import { readOptions } from "../../src/deadline.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

it("counts a hangup during search and save as client_closed in the log and metrics", {
  timeout: 60_000,
}, async (t) => {
  const dir = await tempDir("disconnect");
  cleanupLast(t, dir);
  const controller = new AbortController();
  class DisconnectingEmbedder extends ScriptedEmbedder {
    async embedQueries(words: string[]) {
      // Hang up only once the server has read the whole query and started searching.
      const { signal } = readOptions();
      assert.ok(signal);
      controller.abort();
      await once(signal, "abort");
      return this.embedTexts(words);
    }
  }
  const index = await LocalIndex.open({
    dir,
    fields: {},
    collection: "a",
    embedder: new DisconnectingEmbedder(),
  });
  t.after(() => index.close());
  await index.put({ id: "one", markdown: "trees" });
  const metrics = createMetricsKey({ label: "scraper" });
  const lines: Record<string, unknown>[] = [];
  const logged = Promise.withResolvers<void>();
  const server = await startServer({
    indexes: [index],
    keys,
    metricsKeys: [metrics.entry],
    log(line) {
      const record = JSON.parse(line);
      if (record.event !== "request") return;
      lines.push(record);
      if (lines.length === 2) logged.resolve();
    },
  });
  t.after(() => server.close());
  const url = server.url + "/v1/collections/a/";
  const headers = { authorization: `Bearer ${bearer}` };
  const search = fetch(url + "find", {
    method: "POST",
    headers,
    body: JSON.stringify({ words: "trees" }),
    signal: controller.signal,
  });
  await assert.rejects(search, { name: "AbortError" });

  // Let the server receive the headers, then cut the save short mid-body.
  const save = request(url + "put", {
    method: "POST",
    headers: { ...headers, Expect: "100-continue", "Content-Length": 100 },
  });
  save.write('{"documents":');
  await once(save, "continue");
  save.on("error", () => {});
  save.destroy();
  await logged.promise;

  assert.deepEqual(lines.map((line) => line.operation).sort(), ["find", "put"]);
  for (const line of lines) {
    assert.equal(line.outcome, "client_closed");
    assert.equal(line.status, 499);
    assert.equal(line.failure, undefined);
  }
  const response = await fetch(server.url + "/metrics", {
    headers: { authorization: `Bearer ${metrics.secret}` },
  });
  assert.equal(response.status, 200);
  const counters = (await response.text())
    .split("\n")
    .filter((line) => line.startsWith("groveindex_requests_total{"));
  assert.deepEqual(counters.sort(), [
    'groveindex_requests_total{operation="find",outcome="client_closed"} 1',
    'groveindex_requests_total{operation="put",outcome="client_closed"} 1',
  ]);
});

it("logs a save cut short by server shutdown as unavailable", { timeout: 10000 }, async (t) => {
  const dir = await tempDir("shutdown");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    fields: {},
    collection: "a",
    embedder: new ScriptedEmbedder(),
  });
  t.after(() => index.close());
  const logged = Promise.withResolvers<Record<string, unknown>>();
  const server = await startServer({
    indexes: [index],
    keys,
    stopTimeoutMs: 0,
    log(line) {
      const record = JSON.parse(line);
      if (record.event === "request") logged.resolve(record);
    },
  });
  t.after(() => server.close());
  const save = request(server.url + "/v1/collections/a/put", {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, Expect: "100-continue", "Content-Length": 100 },
  });
  save.write('{"documents":');
  await once(save, "continue");
  // Leave the upload open until the server closes the connection.
  save.on("error", () => {});
  await server.close();
  const line = await logged.promise;
  assert.equal(line.operation, "put");
  assert.equal(line.outcome, "unavailable");
  assert.equal(line.status, 503);
});
