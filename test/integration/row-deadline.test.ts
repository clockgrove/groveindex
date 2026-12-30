import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex } from "../../src/source.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("get, list and media honor cancellation locally and deadlines over HTTP", async (t) => {
  const dir = await tempDir("row-deadline");
  const local = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder() });
  const server = await startServer({ indexes: [local], keys });
  t.after(async () => {
    await server.close();
    await local.close();
    await cleanup(dir);
  });
  const keyVariable = "GROVEINDEX_ROW_TEST_KEY";
  process.env[keyVariable] = bearer;
  const remote = await openClient({ url: server.url, keyVariable });
  const signal = AbortSignal.abort();
  const expired = { name: "GroveIndexError", code: "deadline_exceeded" };
  const sha256 = "a".repeat(64);
  for (const index of [local, remote]) {
    await assert.rejects(index.get({ id: "doc", signal }), expired);
    await assert.rejects(index.list({ signal }), expired);
  }
  await assert.rejects(local.hasMedia({ sha256, signal }), expired);
  for (const [op, request] of Object.entries({ get: { id: "doc" }, list: {}, media: { sha256 } })) {
    const response = await fetch(server.url + "/v1/collections/default/" + op, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ ...request, deadlineMs: 0 }),
    });
    assert.equal(response.status, 504, op);
    const body = (await response.json()) as { error: { code: string } };
    assert.deepEqual(Object.keys(body), ["error"]);
    assert.equal(body.error.code, "deadline_exceeded");
  }
});

test("media deadline disconnects an in-flight HTTPS blob download", {
  timeout: 5000,
}, async (t) => {
  const disconnected = Promise.withResolvers<void>();
  const upstream = createServer((_req, res) => {
    res.once("close", () => disconnected.resolve());
    res.write("partial");
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    return upstream[Symbol.asyncDispose]();
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const local = await LocalIndex.open({
    dir: ".",
    store: new MemoryStore(),
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  const sha256 = sha256Hex("doc");
  await local.sync({
    documents: [
      {
        id: "doc",
        uri: "doc://doc",
        version: "1",
        fields: {},
        content: {
          sha256,
          views: [{ view: "v", sha256, image: Buffer.from("doc").toString("base64") }],
        },
      },
    ],
  });
  const server = await startServer({
    indexes: [local],
    keys,
    blobSource: {
      uri: "https://blobs.example",
      fetch: (_url, init) => fetch(`http://127.0.0.1:${address.port}`, init),
    },
  });
  t.after(async () => {
    await server.close();
    await local.close();
  });
  const response = await fetch(server.url + "/v1/collections/default/media", {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ sha256, deadlineMs: 500 }),
  });
  assert.equal(response.status, 504);
  const body = (await response.json()) as { error: { code: string } };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(body.error.code, "deadline_exceeded");
  await disconnected.promise;
});
