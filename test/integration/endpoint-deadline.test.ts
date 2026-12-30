import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { localTextEmbedder } from "../../src/local-endpoint.ts";
import { MemoryStore } from "../../src/memory-store.ts";

test("aborting find disconnects the in-flight local text request", { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  const disconnected = Promise.withResolvers<void>();
  const server = createServer((req, res) => {
    res.once("close", () => disconnected.resolve());
    req.resume();
    req.once("end", () => controller.abort());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return server[Symbol.asyncDispose]();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const embedder = await localTextEmbedder({
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: "example",
    dimension: 2,
  });
  const index = await LocalIndex.open({ dir: ".", store: new MemoryStore(), fields: {}, embedder });
  await assert.rejects(index.find({ words: "trees", signal: controller.signal }), {
    code: "deadline_exceeded",
  });
  await disconnected.promise;
});
