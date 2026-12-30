import assert from "node:assert/strict";
import { totalmem } from "node:os";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import * as arrow from "apache-arrow";
import { cacheLimit, LanceStore, setCacheLimit } from "../../src/lance-store.ts";
import {
  defaultBodyBudget,
  defaultCacheLimit,
  defaultDocumentLimit,
  processMemory,
} from "../../src/memory.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const options = { embedders: [{ id: "text", revision: "1", dimension: 2 }], fields: {} };

test("the memory limits derive from the memory the process may use", () => {
  assert.ok(processMemory() > 0 && processMemory() <= totalmem());
  assert.equal(defaultCacheLimit(1000), 250);
  assert.equal(defaultBodyBudget(1000), 125);
  assert.equal(defaultDocumentLimit(2 ** 30), 16 * 2 ** 20);
  assert.equal(defaultDocumentLimit(2 ** 36), 256 * 2 ** 20);
  setCacheLimit(undefined);
  assert.equal(cacheLimit(), defaultCacheLimit());
});

test("a cache limit must be a positive whole number of bytes", (t) => {
  t.after(() => setCacheLimit(undefined));
  for (const bad of [0, -1, 1.5, Number.NaN, 2 ** 60])
    assert.throws(
      () => setCacheLimit(bad),
      (e: { code?: string }) => e.code === "invalid_input",
    );
});

test("every store shares one session sized from the limit", async (t) => {
  t.after(() => setCacheLimit(undefined));
  const sessions: { args: unknown[] }[] = [];
  const used: unknown[] = [];
  class Spy extends lancedb.Session {
    constructor(...args: [bigint?, bigint?]) {
      super(...args);
      sessions.push({ args });
    }
  }
  const spied = {
    ...lancedb,
    Session: Spy,
    connect: (uri: string, o?: { session?: unknown }) => {
      used.push(o?.session);
      return lancedb.connect(uri, o as lancedb.ConnectionOptions);
    },
  } as unknown as typeof lancedb;
  const importLance = async () => ({ lancedb: spied, arrow });
  const dir = await tempDir("cache-limit");
  cleanupLast(t, dir);
  const embedder = { id: "text", revision: "1", dimension: 2, retention: "zero" as const };

  setCacheLimit(4_000_000);
  const a = await LanceStore.open(dir, { ...options, importLance });
  const b = await LanceStore.open(dir, { ...options, importLance });
  t.after(() => {
    a.close();
    b.close();
  });
  await a.recordEmbedders([embedder]);
  await b.embedders();
  assert.deepEqual(sessions[0]?.args, [3_000_000n, 1_000_000n]);
  assert.ok(used.length >= 2 && used.every((s) => s === used[0] && s instanceof Spy));
  assert.equal(sessions.length, 1);

  setCacheLimit(8_000_000);
  const c = await LanceStore.open(dir, { ...options, importLance });
  t.after(() => c.close());
  await c.embedders();
  assert.deepEqual(sessions[1]?.args, [6_000_000n, 2_000_000n]);

  setCacheLimit(undefined);
  assert.equal(cacheLimit(), defaultCacheLimit());
});
