import assert from "node:assert/strict";
import { test } from "node:test";
import { openIndex, ScriptedEmbedder, waitForJob } from "../../src/index.ts";
import { noBucket } from "../helpers/bucket.ts";
import { ids, note, place } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

test("restoring a snapshot keeps out IDs removed before and after it, even after resubmission", {
  skip: noBucket,
  timeout: 300_000,
}, async (t) => {
  const { s3, serve } = await place(t);
  const flags = ["--backup", `${s3.root}/backup`];
  const first = await serve(flags);
  await first.client.put(["kept", "absent", "again"].map(note));
  await first.client.remove(["absent"]);
  assert.deepEqual(await ids(first.client), ["again", "kept"]);
  const id = await first.client.takeSnapshot();
  await until(async () => (await first.client.snapshots()).snapshots.some((s) => s.id === id));
  await first.client.remove(["again"]);
  await first.stop();

  // Finish erasure so the removal row itself can no longer protect the old version.
  const at = (name: string) => ({
    uri: `${s3.root}/${name}`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  });
  const index = await openIndex({
    backend: "local",
    dir: first.dir,
    store: { dir: first.dir, copy: { ...at("copy"), savedInCopy: true, backup: at("backup") } },
    fields: {},
    embedder: new ScriptedEmbedder(),
  });
  try {
    for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
      assert.ok(looks < 5, "the removal completes");
  } finally {
    await index.close();
  }

  const second = await serve(flags);
  const { client } = second;
  assert.deepEqual(await ids(client), ["kept"]);
  const documents = ["absent", "again"].map((id) => ({ id, markdown: "New orchard." }));
  const { job } = await client.submit({ documents });
  assert.equal((await waitForJob(client, job)).committed, 2);
  assert.deepEqual(await ids(client), ["absent", "again", "kept"]);
  const begun = await client.restoreSnapshot(id);
  await second.closed;
  assert.equal(second.child.exitCode, 75);
  const restored = await serve(flags);
  assert.deepEqual(await ids(restored.client), ["kept"]);
  const { copy } = await restored.client.status();
  assert.equal(copy?.restored?.id, begun.id);
  assert.equal(copy?.restored?.removedAgain, 1);
});
