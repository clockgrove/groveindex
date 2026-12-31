import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  FOLDER_FIELDS,
  folderSource,
  GroveIndexClient,
  openIndex,
  startServer,
  syncSource,
  waitForJob,
} from "../../src/index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const sample = "ghp_" + "aB2".repeat(12);

async function setup(t: TestContext, bodyLimit?: number) {
  const folder = await tempDir("secret-input");
  const dir = await tempDir("secret-index");
  cleanupLast(t, folder, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    removeSecrets: true,
    bodyLimit,
  });
  t.after(() => index.close());
  return { folder, index };
}

async function listed(t: TestContext, location: string) {
  const { folder, index } = await setup(t);
  await writeFile(join(folder, "a.md"), "First document");
  await writeFile(join(folder, "b.md"), location === "text" ? "Deploy " + sample : "Deploy");
  if (location !== "text") {
    const key = location === "field" ? "creator" : "extra";
    await writeFile(join(folder, ".b.md.public.json"), JSON.stringify({ [key]: sample }));
  }
  return (batch: number) => syncSource(index, folderSource(folder), { batch });
}

for (const location of ["text", "field", "sidecar"]) {
  for (const batch of [1, 2]) {
    test(`first sync counts one secret in the ${location} with batch size ${batch}`, async (t) => {
      const sync = await listed(t, location);
      const result = await sync(batch);
      assert.equal(result.written, 2);
      assert.equal(result.secretsRemoved, 1);
    });
  }
  test(`unchanged sync omits the count for the ${location}`, async (t) => {
    const sync = await listed(t, location);
    assert.equal((await sync(2)).written, 2);
    const result = await sync(1);
    assert.equal(result.written, 0);
    assert.ok(!("secretsRemoved" in result));
  });
}

test("first sync through the server counts a listed field in only its own job", async (t) => {
  const { folder, index } = await setup(t);
  await writeFile(join(folder, "a.md"), "First document");
  await writeFile(join(folder, "b.md"), "Second document");
  await writeFile(join(folder, ".b.md.public.json"), JSON.stringify({ creator: sample }));
  const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
  try {
    const client = new GroveIndexClient({ url: server.url, key: bearer });
    const result = await syncSource(client, folderSource(folder), { batch: 1, wait: false });
    assert.ok("jobs" in result);
    assert.equal(result.jobs.length, 2);
    const jobs = await Promise.all(result.jobs.map((id) => waitForJob(client, id)));
    assert.deepEqual(
      jobs.map((job) => job.committed),
      [1, 1],
    );
    assert.deepEqual(jobs.map((job) => job.secretsRemoved ?? 0).sort(), [0, 1]);
  } finally {
    await server.close();
  }
});

for (const queued of [false, true]) {
  test(`file put counts one secret from the ${queued ? "queue file" : "prepared document"}`, async (t) => {
    const { folder, index } = await setup(t, 10_000);
    const file = join(folder, "note.txt");
    const body = "notes ".repeat(1000);
    await writeFile(file, body + sample);
    // Each input fits alone. Together their text exceeds the prepared document limit,
    // so only the first stays in memory and the second is converted from the queue.
    const docs = queued
      ? [
          { id: "first", markdown: body },
          { id: "note", file },
        ]
      : [{ id: "note", file }];
    const result = await index.put(docs);
    assert.ok("writtenIds" in result);
    assert.deepEqual(
      result.writtenIds,
      docs.map((d) => d.id),
    );
    assert.equal(result.secretsRemoved, 1);
  });
}
