import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore } from "../../src/lance-store.ts";
import { LanceFolder } from "../../src/lance-store/folder.ts";
import type { ErrorBody } from "../../src/routes.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a refused put logs the upkeep lock holder and its age at timeout", async (t) => {
  const dir = await tempDir("lock-holder");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const lines: string[] = [];
  const server = await startServer({
    store: { dir },
    collection: "a",
    embedder,
    keys,
    log: (line) => lines.push(line),
  });
  t.after(() => server.close());
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  t.after(() => store.close());
  t.mock.getter(LanceFolder.prototype, "lockTimeoutMs", () => 200);
  const start = performance.now();
  const held = await store["stepLock"]();
  try {
    await sleep(300);
    const response = await fetch(server.url + "/v1/collections/a/put", {
      method: "POST",
      headers: { authorization: "Bearer " + bearer },
      body: JSON.stringify({ documents: [{ id: "one", markdown: "One" }] }),
    });
    assert.equal(response.status, 409);
    const body = (await response.json()) as ErrorBody;
    assert.equal(body.error.code, "store_locked");
    assert.ok(!JSON.stringify(body).includes("upkeep"));
    const line = lines.map((line) => JSON.parse(line)).find((line) => line.operation === "put");
    assert.equal(line.outcome, "store_locked");
    const { heldMs, ...holder } = line.lockHolder;
    assert.deepEqual(holder, { name: "step", work: "upkeep" });
    assert.ok(heldMs >= 500 && heldMs <= Math.ceil(performance.now() - start));
  } finally {
    await held.release();
  }
});
