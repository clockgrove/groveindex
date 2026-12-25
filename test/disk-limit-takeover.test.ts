import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { folderBytes } from "../src/durable.ts";
import { adoptCopy, Follower } from "../src/folder-copy.ts";
import type { LanceStore } from "../src/lance-store.ts";
import type { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { noBucket, throughBucket } from "./helpers/bucket.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { ids, note, place, refused } from "./helpers/saved-in-copy.ts";
import { until } from "./helpers/until.ts";

const MIB = 2 ** 20;

test("a server that takes the copy over keeps the disk limit it was started with", {
  timeout: 120_000,
  skip:
    (process.platform === "win32" && "Windows has no SIGUSR2 to tell a server with") || noBucket,
}, async (t) => {
  const { serve } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));
  // The index has room, and a save beside it has not.
  const next = await serve(["--follow", "--disk-limit", String(2 * MIB)]);
  assert.deepEqual(await ids(next.client), ["a"]);
  next.child.kill("SIGUSR2");
  await until(async () => (await fetch(`${next.url}/writez`)).status === 200);
  const { code, details } = await refused(next.client.put(note("b")));
  assert.equal(code, "disk_full");
  assert.equal((details as { limitBytes: number }).limitBytes, 2 * MIB);
  assert.deepEqual(await ids(next.client), ["a"]);
  assert.ok((await folderBytes(next.dir)) <= 2 * MIB);
});

/** An index with a copy in a bucket, the record of the copy, and new folders. */
async function copied(t: TestContext) {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  };
  const folder = async () => {
    const dir = await tempDir("disk-limit-copy");
    cleanupLast(t, dir);
    return dir;
  };
  const dir = await folder();
  const index = (await openIndex({
    backend: "local",
    dir,
    store: { dir, copy },
    embedder: new ScriptedEmbedder(),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  const save = async (id: string, words = 1) => {
    await index.put({ id, markdown: `${id} lantern `.repeat(words) });
    assert.ok(await (index as unknown as { store: LanceStore }).store.copy!.reach(true));
  };
  const current = async () => (await fetch(`${s3.url}/copy/current`)).text();
  return { copy, folder, index, save, current };
}

test("a copy that does not fit under the limit is neither followed nor taken over", {
  timeout: 120_000,
  skip: noBucket,
}, async (t) => {
  const { copy, folder, save, current } = await copied(t);
  await save("a");
  const before = await current();
  const full = { code: "disk_full" };
  const small = { ...copy, diskLimit: 1000 };
  for (const start of [
    (dir: string) => Follower.start(dir, small, () => {}),
    (dir: string) => adoptCopy(dir, small),
  ]) {
    const dir = await folder();
    await assert.rejects(start(dir), full);
    assert.ok((await folderBytes(dir)) <= 1000, "nothing was downloaded");
  }

  // The tables have room, and the ledger that the writer needs beside them has not.
  const measured = await folder();
  await (await Follower.start(measured, copy, () => {})).close();
  const dir = await folder();
  const diskLimit = (await folderBytes(measured)) + 1000;
  const follower = await Follower.start(dir, { ...copy, diskLimit }, () => {});
  t.after(() => follower.close());
  await assert.rejects(follower.takeOver(), full);
  assert.equal(follower.failure?.code, "disk_full");
  assert.ok((await folderBytes(dir)) <= diskLimit);
  // So the writer is still the one there was, and its next save lands.
  assert.equal(await current(), before);
  await save("b");
});

test("a server stops following a copy that has outgrown its limit", {
  timeout: 120_000,
  skip: noBucket,
}, async (t) => {
  const { copy, folder, save } = await copied(t);
  await save("a", 20_000);
  const dir = await folder();
  const diskLimit = Math.floor(1.5 * (await sizeOf(copy, await folder())));
  const ended = Promise.withResolvers<unknown>();
  const follower = await Follower.start(dir, { ...copy, diskLimit }, ended.resolve);
  t.after(() => follower.close());
  // Both versions of the document are more than the limit, and either is not.
  await save("a", 20_001);
  assert.equal(((await ended.promise) as { code: string }).code, "disk_full");
  await follower.close();
  assert.ok((await folderBytes(dir)) <= diskLimit);
});

test("a folder that starts to follow or is taken over has the version before make room for the next", {
  timeout: 120_000,
  skip: noBucket,
}, async (t) => {
  const { copy, folder, index, save } = await copied(t);
  await save("a", 20_000);
  await save("b", 20_000);
  const [dir, taken] = [await folder(), await folder()];
  const diskLimit = Math.floor(1.1 * (await sizeOf(copy, dir)));
  await sizeOf(copy, taken);
  // The erasure writes what stays into new files.
  await index.remove("a");
  for (let looks = 0; !(await index.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  const next = await sizeOf(copy, await folder());
  assert.ok((await folderBytes(dir)) + next > diskLimit && next < diskLimit);
  assert.ok((await sizeOf({ ...copy, diskLimit }, dir)) <= diskLimit);
  await adoptCopy(taken, { ...copy, diskLimit });
  assert.ok((await folderBytes(taken)) <= diskLimit);
});

/** The bytes a follower's folder takes. */
async function sizeOf(copy: Parameters<typeof adoptCopy>[1], dir: string) {
  await (await Follower.start(dir, copy, () => {})).close();
  return folderBytes(dir);
}
