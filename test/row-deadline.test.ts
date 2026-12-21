import assert from "node:assert/strict";
import { test } from "node:test";
import { LocalIndex } from "../src/local.ts";
import { RemoteIndex } from "../src/remote-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("get, list and media honor cancellation locally and deadlines over HTTP", async (t) => {
  const dir = await tempDir("row-deadline");
  const local = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder() });
  const server = await startServer({ indexes: [local], keys });
  t.after(async () => {
    await server.close();
    local.close();
    await cleanup(dir);
  });
  const keyVariable = "GROVEINDEX_ROW_TEST_KEY";
  process.env[keyVariable] = bearer;
  const remote = await RemoteIndex.open({ url: server.url, keyVariable });
  const signal = AbortSignal.abort();
  const expired = { name: "GroveIndexError", code: "deadline_exceeded" };
  const sha256 = "a".repeat(64);
  for (const index of [local, remote]) {
    await assert.rejects(index.get({ id: "doc", signal }), expired);
    await assert.rejects(index.list({ signal }), expired);
  }
  await assert.rejects(local.hasMedia({ sha256, signal }), expired);
  for (const [op, request] of Object.entries({ get: { id: "doc" }, list: {}, media: { sha256 } })) {
    const response = await fetch(server.url + "/v1/indexes/default/" + op, {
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
