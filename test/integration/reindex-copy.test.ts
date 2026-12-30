import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { Current } from "../../src/bucket-copy.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { Tenant } from "../../src/tenant.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

test("the copy turns to the next embedders in one change, and a follower that has them with it", {
  timeout: 600_000,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = { uri: `${s3.root}/copy`, options: { endpoint: s3.endpoint } };
  const embedder = (id: string) => Object.assign(new ScriptedEmbedder(8), { id }) as never;
  const open = async (names: string[], follow = false) => {
    const dir = await tempDir("reindex-copy");
    cleanupLast(t, dir);
    const tenant = await Tenant.open({
      store: { dir, copy: { ...copy, savedInCopy: true } },
      models: join(dir, "models"),
      embedder: embedder(names[0]!),
      ...(names[1] && { nextEmbedder: embedder(names[1]) }),
      follow,
    });
    t.after(() => tenant.close());
    tenant.begin();
    return { tenant, index: tenant.served(tenant.indexes.get("default")!) };
  };
  const held = async ({ index }: Awaited<ReturnType<typeof open>>) =>
    (await index.list({ limit: 1000 })).documents.map(({ id }) => id).sort();

  const writer = await open(["old", "next"]);
  await writer.index.put([{ id: "note", markdown: "A note about herons." }]);
  const follower = await open(["old", "next"], true);
  const without = await open(["old"], true);
  assert.deepEqual(await held(without), ["note"]);

  const saved = ["note"];
  await writer.tenant.controlReindex("start");
  while ((await writer.tenant.reindex()).state !== "switched") {
    const id = `during-${saved.length}`;
    await writer.index.put({ id, markdown: `Saved as number ${saved.length}.` });
    saved.push(id);
  }
  // The table before gets no save from here on.
  await writer.index.put({ id: "after", markdown: "Saved after the switch." });
  saved.push("after");
  // Both tables are in the copy until the change is finished.
  const current = (await (await fetch(`${s3.url}/copy/current`)).json()) as Current;
  const tables = Object.keys(current.tables).filter((name) => name.startsWith("documents_"));
  assert.equal(tables.length, 2);
  await until(async () => (await held(follower)).length === saved.length);
  assert.equal((await follower.index.status()).recordedEmbedder?.id, "next");
  await assert.rejects(
    until(() => without.index.find({ words: "herons" }).then(() => false)),
    {
      code: "embedder_changed",
    },
  );

  // The writer's disk is lost: every save that was answered is in the copy.
  await writer.tenant.close();
  const again = await open(["old", "next"]);
  assert.deepEqual(await held(again), saved.sort());
  assert.equal((await again.index.status()).recordedEmbedder?.id, "next");
  await again.tenant.controlReindex("finish");
  assert.equal((await again.tenant.reindex()).state, "none");
});
