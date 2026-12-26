import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { it } from "node:test";
import { createMetricsKey } from "../src/keys.ts";
import { localTextEmbedder } from "../src/local-endpoint.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

it("counts a hangup during search and save as client_closed in the log and metrics", {
  timeout: 10000,
}, async (t) => {
  const dir = await tempDir("disconnect");
  cleanupLast(t, dir);
  // Wait until the search is embedding the query before hanging up.
  const embedding = Promise.withResolvers<void>();
  const endpoint = createServer((req) => {
    req.resume();
    req.once("end", () => embedding.resolve());
  });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => {
    endpoint.closeAllConnections();
    return endpoint[Symbol.asyncDispose]();
  });
  const address = endpoint.address();
  assert.ok(address && typeof address !== "string");
  const metrics = createMetricsKey({ label: "scraper" });
  const lines: Record<string, unknown>[] = [];
  const logged = Promise.withResolvers<void>();
  const server = await startServer({
    store: { dir },
    collection: "a",
    embedder: await localTextEmbedder({
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: "example",
      dimension: 2,
    }),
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
  const controller = new AbortController();
  const search = fetch(url + "find", {
    method: "POST",
    headers,
    body: JSON.stringify({ words: "trees" }),
    signal: controller.signal,
  });
  await embedding.promise;
  controller.abort();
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
