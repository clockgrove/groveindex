import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { waitForJob } from "../../src/portable.ts";
import { settle } from "../../src/restore.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

test("restore keeps an erased id out after a words-first resubmission", async (t) => {
  const dir = await tempDir("submitted-restore");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const open = (name: string) => LocalIndex.open({ dir: join(dir, name), fields: {}, embedder });
  const first = await open("live");
  await first.put([
    { id: "kept", markdown: "A book." },
    { id: "again", markdown: "Old lantern." },
  ]);
  await first.close();
  await cp(join(dir, "live"), join(dir, "snapshot"), { recursive: true });
  const now = await open("live");
  t.after(() => now.close());
  await now.remove(["again"]);
  await now.finishRemoval({ now: true });
  const release = Promise.withResolvers<void>();
  const embed = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    if (texts.some((s) => s.includes("orchard"))) await release.promise;
    return embed(texts);
  };
  const { job } = await now.submit({ documents: { id: "again", markdown: "New orchard." } });
  try {
    await until(async () => (await now.job(job)).wordsOnly === 1);
  } finally {
    release.resolve();
  }
  assert.equal((await waitForJob(now, job)).committed, 1);
  const then = await open("snapshot");
  t.after(() => then.close());
  // Apply the same restore reconciliation as the snapshot server to a local folder copy.
  const state = async (index: LocalIndex) => {
    const store = index.lanceStore!;
    return { store, ledger: (await store.ledger())! };
  };
  await settle(await state(now), await state(then), join(dir, "restore.db"), false);
  assert.deepEqual(
    (await then.list()).documents.map((d) => d.id),
    ["kept"],
  );
});
