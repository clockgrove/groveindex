import assert from "node:assert/strict";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Row } from "../../src/store.ts";
import { Tenant } from "../../src/tenant.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

async function switched(t: TestContext, backlog = false) {
  const dir = await tempDir("tenant-close");
  cleanupLast(t, dir);
  const embedder = (id: string) => Object.assign(new ScriptedEmbedder(8), { id }) as never;
  const open = (diskLimit?: number) =>
    Tenant.open({
      store: { dir, ...(diskLimit && { diskLimit }) },
      models: join(dir, "models"),
      embedder: embedder("old"),
      nextEmbedder: embedder("next"),
    });
  const put = (tenant: Tenant, id: string) =>
    tenant.served(tenant.indexes.get("default")!).put({ id, markdown: id });
  const roomy = await open();
  try {
    await put(roomy, "a");
    if (backlog) {
      // Enough rows outside the index make upkeep take its own lock before the step lock.
      const store = (roomy.indexes.get("default") as LocalIndex).lanceStore!;
      await store.optimize();
      const [hit] = await store.query({ vectors: true, limit: 1 });
      await store.upsert(
        Array.from({ length: 100 }, (_, i) => ({
          ...(hit!.row as Row),
          key: `bulk-${i}`,
          id: `bulk-${i}`,
          path: `bulk-${i}`,
          tree: "bulk",
        })),
      );
    }
  } finally {
    await roomy.close();
  }

  const tenant = await open(1000);
  const release = Promise.withResolvers<void>();
  t.after(async () => {
    release.resolve();
    await tenant.close();
  });
  const index = () => tenant.indexes.get("default") as LocalIndex;
  const previous = index();
  const store = previous.lanceStore!;
  // Hold the real disk check just before upkeep opens its lock files.
  const ready = Promise.withResolvers<boolean>();
  const outside = store["outsideIndexes"].bind(store);
  store["outsideIndexes"] = async () => {
    const result = await outside();
    ready.resolve(result);
    await release.promise;
    return result;
  };
  await assert.rejects(put(tenant, "b"), { code: "disk_full" });
  const first = await ready.promise;
  if (backlog) assert.equal(first, true);
  await tenant.controlReindex("start");
  await until(
    async () => index().lanceStore !== store && (await tenant.reindex()).state === "switched",
  );

  return { tenant, dir, store, release, previous, active: index() };
}

test("close waits for disk-limit upkeep on the previous writer after an embedder switch", {
  timeout: 120_000,
}, async (t) => {
  const { tenant, store, release, previous, active } = await switched(t);
  // Let upkeep proceed when shutdown asks it to stop, or when close returns too soon.
  const limits: number[] = [];
  // Both closes must start before the previous writer finishes its upkeep.
  for (const writer of [previous, active]) {
    const close = writer.close.bind(writer);
    t.mock.method(writer, "close", (options?: { lastMs?: number }) => {
      limits.push(options?.lastMs ?? Infinity);
      return close(options);
    });
  }
  const order: string[] = [];
  const upkeep = store.idle().then(() => {
    order.push("upkeep");
    return limits.slice();
  });
  store["resting"].signal.addEventListener("abort", () => release.resolve(), { once: true });
  await tenant.close();
  order.push("close");
  release.resolve();
  const started = await upkeep;
  assert.deepEqual(order, ["upkeep", "close"]);
  assert.deepEqual(started, [5000, 5000]);
});

test("disk-limit upkeep cannot recreate locks after the stop window expires", {
  timeout: 120_000,
}, async (t) => {
  const { tenant, dir, store, release, previous } = await switched(t, true);
  const close = previous.close.bind(previous);
  t.mock.method(previous, "close", () => close({ lastMs: 10 }));
  const upkeep = store.idle();
  await tenant.close();

  // Start removing the folder while the previous writer is still in its disk check.
  const locks = ["step.wait.lock", "step.lock", "upkeep.wait.lock", "upkeep.lock"];
  for (const name of locks) await rm(join(dir, name), { force: true });
  release.resolve();
  await upkeep;
  assert.deepEqual(
    (await readdir(dir)).filter((name) => locks.includes(name)),
    [],
  );
});
