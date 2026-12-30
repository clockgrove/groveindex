import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { cacheKey, embedderKey } from "../../src/embedder.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

class Counting extends ScriptedEmbedder {
  asked: string[] = [];
  override async embedTexts(texts: string[]) {
    this.asked.push(...texts);
    return super.embedTexts(texts);
  }
}

async function two(t: TestContext) {
  const dir = await tempDir("cache-by-collection");
  const embedder = new Counting(8);
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
  const open = (collection: string) =>
    LocalIndex.open({ dir, embedder, fields: {}, store, collection });
  const [first, second] = [await open("first"), await open("second")];
  t.after(async () => {
    await first.close();
    await second.close();
    store.close();
    await cleanup(dir);
  });
  const cached = async (key: string, text: string) =>
    (await store.cachedVectors(key, [{ sha256: sha256Hex(text), view: "#text" }])).length;
  return { embedder, store, first, second, cached };
}

const text = "the bridge opens at noon";

test("content in two collections is embedded for each, and a rebuild of one leaves the other's cache", async (t) => {
  const { embedder, store, first, second, cached } = await two(t);
  await first.put({ id: "a", markdown: text });
  const once = embedder.asked.length;
  assert.ok(once > 0);
  await second.put({ id: "b", markdown: text });
  assert.equal(embedder.asked.length, 2 * once);
  await first.put({ id: "c", markdown: text });
  assert.equal(embedder.asked.length, 2 * once, "the same collection reads its own cache");
  // One that no document uses yet, as while a job runs.
  await store.cacheVectors(cacheKey("first", embedder), [
    { sha256: sha256Hex("queued"), view: "#text", vec: new Float32Array(8).fill(1) },
  ]);
  await store.resetTree("second", { keepVectors: false });
  await first.finishRemoval({ now: true });
  assert.equal(await cached(cacheKey("first", embedder), "queued"), 1);
  assert.equal(await cached(cacheKey("second", embedder), text), 0);
  assert.equal(await cached(cacheKey("first", embedder), text), 1);
});

test("a reset that is killed has recorded what the cached vectors and vendor jobs leave behind", async (t) => {
  const { store, second } = await two(t);
  await second.put({ id: "b", markdown: text });
  const killed = new Error("killed");
  const inside = store as unknown as {
    clearBuild(): Promise<void>;
    ledger(): Promise<{ clearVendorJobs(): void }>;
  };
  const cleared = t.mock.method(inside, "clearBuild", async () => {
    throw killed;
  });
  await assert.rejects(store.resetTree("second", { keepVectors: false }), killed);
  const [collection] = await store.removals();
  assert.deepEqual([collection?.unused, collection?.unusedIn], [true, ["second"]]);
  cleared.mock.restore();
  await second.finishRemoval({ now: true });
  assert.deepEqual(await store.removals(), []);

  await second.put({ id: "b", markdown: text });
  t.mock.method(await inside.ledger(), "clearVendorJobs", () => {
    throw killed;
  });
  await assert.rejects(store.reset({ keepVectors: false }), killed);
  const [whole] = await store.removals();
  assert.deepEqual([whole?.unused, whole?.unusedIn], [true, undefined]);
});

test("a view that does not match its sha256 is refused", async (t) => {
  const { first } = await two(t);
  const views = [{ kind: "text" as const, view: "main", sha256: sha256Hex("else"), text }];
  await assert.rejects(
    first.sync({
      documents: [{ id: "a", uri: "doc:a", version: "1", content: { sha256: "x", views } }],
    }),
    { code: "invalid_input" },
  );
});

test("cached vectors under no collection are not read, and go with the next removal", async (t) => {
  const { embedder, store, first, cached } = await two(t);
  const old = embedderKey(embedder);
  const vec = new Float32Array(8).fill(1);
  await store.cacheVectors(old, [
    { sha256: sha256Hex(text), view: "#text", vec },
    { sha256: sha256Hex("canary"), view: "#canary", vec },
  ]);
  await first.put({ id: "a", markdown: text });
  assert.ok(embedder.asked.includes(text));
  await first.put({ id: "b", markdown: "another note" });
  await first.remove(["b"]);
  await first.finishRemoval({ now: true });
  const canary = { sha256: sha256Hex("canary"), view: "#canary" };
  assert.equal((await store.cachedVectors(old, [canary])).length, 1);
  assert.equal(await cached(old, text), 0);
  assert.equal(await cached(cacheKey("first", embedder), text), 1);
  assert.equal((await first.find({ words: "bridge" })).hits[0]!.id, "a");
});
