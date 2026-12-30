import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { CANARY_TEXT } from "../../src/canary.ts";
import type { Embedder } from "../../src/embedder.ts";
import type { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { Tenant } from "../../src/tenant.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { hostedSpace, scriptedRoute } from "../helpers/hosted.ts";

async function changing(t: TestContext, nextEmbedder: Embedder) {
  const dir = await tempDir("reindex-cost");
  cleanupLast(t, dir);
  const tenant = await Tenant.open({
    store: { dir },
    models: join(dir, "models"),
    embedder: new ScriptedEmbedder(),
    nextEmbedder,
    fields: {},
  });
  t.after(() => tenant.close());
  tenant.begin();
  const index = () => tenant.indexes.get("default") as LocalIndex;
  await index().sync({
    documents: ["Red lantern", "Red lantern", "Green bridge"].map((text, i) => ({
      id: String(i),
      uri: `urn:${i}`,
      version: "1",
      text,
      textInViews: true,
      passageTitle: "Note",
      content: {
        sha256: sha256Hex(text),
        views: [{ view: "words", kind: "text", text, sha256: sha256Hex(text) }],
      },
    })),
  });
  return { tenant, index };
}

async function rebuild(tenant: Tenant) {
  await tenant.controlReindex("start");
  for (;;) {
    const plan = await tenant.reindex();
    if (plan.state === "switched") return plan;
    assert.equal(plan.state, "building", JSON.stringify(plan.blocked));
    await sleep(20);
  }
}

test("reindex counts distinct texts and the tokens sent including the check sentence", async (t) => {
  const route = scriptedRoute();
  const next = hostedSpace(route.factory);
  const { tenant } = await changing(t, next);
  const plan = await tenant.reindex();
  assert.equal(plan.documents, 3);
  assert.deepEqual(route.texts(), []);
  await rebuild(tenant);
  const sent = route.texts();
  assert.equal(sent.filter((text) => text === CANARY_TEXT).length, 1);
  assert.deepEqual(sent.sort(), [CANARY_TEXT, "Note\nRed lantern", "Note\nGreen bridge"].sort());
  const [space] = plan.spaces;
  assert.equal(space?.texts, 2);
  assert.equal(space.units?.texts, 2);
  assert.equal(
    space.units.tokens,
    sent.reduce((n, text) => n + next.countTokens!(text), 0),
  );
});

test("reindex shows the disk room checked when going back", async (t) => {
  const { tenant, index } = await changing(
    t,
    Object.assign(new ScriptedEmbedder(), { id: "next" }),
  );
  const { disk } = await rebuild(tenant);
  assert.ok(disk.neededBytes > 0);
  const store = index().lanceStore!;
  let freeBytes = 0;
  t.mock.method(store, "disk", async () => ({ freeBytes, low: false }));
  await assert.rejects(tenant.controlReindex("back"), {
    code: "disk_full",
    details: { neededBytes: disk.neededBytes, freeBytes: 0 },
  });

  // Keep the return job open while the plan is read.
  await store.reindex!.stop();
  freeBytes = disk.neededBytes;
  const started = await tenant.controlReindex("back");
  const plan = await tenant.reindex();
  assert.equal(plan.state, "building");
  assert.equal(plan.job, started.job);
  assert.equal(plan.disk.neededBytes, disk.neededBytes);
});
