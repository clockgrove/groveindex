import assert from "node:assert/strict";
import { cp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { RESTORED } from "../../src/index-format.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { settle } from "../../src/restore.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer } from "../helpers/access.ts";
import { noBucket, realBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";
import { serveProcess } from "../helpers/serve.ts";

const note = (id: string, text = "a note") => ({ id, markdown: `${id} is ${text}` });

/** Opens the index folders of a test by their names. */
async function folders(t: TestContext) {
  const dir = await tempDir("restore");
  cleanupLast(t, dir);
  const open = async (name: string) => {
    const index = (await openIndex({
      backend: "local",
      fields: { note: "string" },
      dir: join(dir, name),
      embedder: new ScriptedEmbedder(),
    })) as LocalIndex;
    const store = index.lanceStore!;
    return { index, state: { store, ledger: (await store.ledger())! } };
  };
  return { dir, open };
}

test("a restored state keeps out what was removed since, cancels what waited, and lists what it lacks", async (t) => {
  const { dir, open } = await folders(t);
  const first = await open("now");
  await first.index.put(["kept", "changed", "gone"].map((id) => note(id)));
  await first.index.close();
  for (const name of ["old", "back"])
    await cp(join(dir, "now"), join(dir, name), { recursive: true });

  const now = await open("now");
  await now.index.put([note("changed", "another note"), note("new")]);
  await now.index.remove(["gone"]);
  for (const bringBack of [false, true]) {
    const then = await open(bringBack ? "back" : "old");
    const { ledger } = then.state;
    const collection = then.index.collection;
    const queued = {
      job: "j",
      collection,
      documents: ["changed", "late"].map((id) => ({ id, kind: "put", fields: {} })),
    };
    ledger.queue(queued as Parameters<typeof ledger.queue>[0]);
    const ids = (...names: string[]) => names.map((id) => ({ collection, id }));
    const left = await settle(now.state, then.state, join(dir, `${bringBack}.db`), bringBack);
    assert.deepEqual(left, {
      // The save that waited then is the one that was done since, so it is not missing.
      notInIt: bringBack ? { count: 1, ids: ids("new") } : { count: 2, ids: ids("changed", "new") },
      removedAgain: bringBack ? 0 : 1,
      cancelled: bringBack ? { count: 0, ids: [] } : { count: 2, ids: ids("changed") },
    });
    const { documents } = await then.index.list({});
    assert.deepEqual(
      documents.map(({ id }) => id).sort(),
      bringBack ? ["changed", "gone", "kept"] : ["changed", "kept"],
    );
    assert.equal(ledger.waiting().length, bringBack ? 2 : 0);
    assert.ok(ledger.last() >= now.state.ledger.last());
    assert.equal((await then.index.status()).removal!.complete, false);
    await then.index.close();
  }

  // From its note on until a new start, a restore keeps every other write out of the folder.
  await writeFile(join(dir, "now", RESTORED), "mark\n");
  await assert.rejects(async () => now.index.put(note("lost")), { code: "unavailable" });
  assert.equal(await now.index.get({ id: "lost" }), null);
  await now.index.close();
});

test("a restored state keeps out a removed document whose id is in use again, and one it cannot tell of", async (t) => {
  const { dir, open } = await folders(t);
  const first = await open("now");
  await first.index.put(["saved", "patched", "again", "erased"].map((id) => note(id)));
  await first.index.close();
  for (const name of ["told", "untold"])
    await cp(join(dir, "now"), join(dir, name), { recursive: true });

  const now = await open("now");
  await now.index.remove(["erased"]);
  // Its rows in the ledger then name it no longer.
  await now.state.store.erase({ now: true });
  assert.ok([...now.state.ledger.absences()].every(({ id }) => id !== "erased"));
  await now.index.remove(["again"]);
  await now.index.put(["saved", "again", "erased"].map((id) => note(id, "another note")));
  await now.index.patch(["patched"], { note: "b" });
  for (const name of ["told", "untold"]) {
    if (name === "untold") now.state.ledger.forget(Date.now() + 1);
    const then = await open(name);
    const left = await settle(now.state, then.state, join(dir, `${name}.db`), false);
    const back = name === "told" ? ["patched", "saved"] : [];
    assert.deepEqual((await then.index.list({})).documents.map(({ id }) => id).sort(), back);
    assert.equal(left.removedAgain, 4 - back.length);
    assert.deepEqual(
      left.notInIt.ids!.map(({ id }) => id),
      ["again", "erased", "patched", "saved"],
    );
    await then.index.close();
  }
  await now.index.close();
});

const timeout = 300_000;

/** Servers of one index with its copy and its snapshots in a bucket, and commands for them. */
async function place(t: TestContext) {
  const s3 = realBucket(t);
  const env = {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
  };
  Object.assign(process.env, env, { GIDX_TEST_KEY: bearer });
  const flags = (copy: string, backup: string) => [
    ...["--copy", `${s3.root}/${copy}`, "--copy-endpoint", s3.endpoint],
    ...["--backup", `${s3.root}/${backup}`],
  ];
  const serve = async (dir: string, copy = "copy", saved = true) => {
    const args = ["--index", dir, ...flags(copy, copy === "copy" ? "backup" : `${copy}-backup`)];
    const server = await serveProcess(t, [...args, ...(saved ? ["--saved-in-copy"] : [])], env);
    return { ...server, client: new GroveIndexClient({ url: server.url, key: bearer }) };
  };
  const folder = async () => {
    const dir = await tempDir("restored");
    cleanupLast(t, dir);
    return dir;
  };
  return { serve, folder, flags, s3 };
}
const ids = async (client: GroveIndexClient) =>
  (await client.list({})).documents.map(({ id }) => id).sort();

for (const saved of [true, false])
  test(`a server goes back to a snapshot and starts again, ${saved ? "with" : "without"} saves in the copy`, {
    timeout,
    skip: noBucket,
  }, async (t) => {
    const { serve, folder } = await place(t);
    const dir = await folder();
    const first = await serve(dir, "copy", saved);
    await first.client.put(["kept", "changed", "gone"].map((id) => note(id)));
    const asked = ["--server", first.url, "--server-key-env", "GIDX_TEST_KEY", "--json"];
    const { stdout } = await gidx([...asked, "snapshot"]);
    const taken = JSON.parse(stdout) as { id: string };
    await first.client.put([note("changed", "another note"), note("new")]);
    await first.client.remove(["gone"]);

    const begun = await first.client.restoreSnapshot(taken.id);
    assert.equal(begun.snapshot, taken.id);
    await first.closed;
    assert.equal(first.child.exitCode, 75);

    const second = await serve(dir, "copy", saved);
    assert.deepEqual(await ids(second.client), ["changed", "kept"]);
    const { hits } = await second.client.find({ words: "another" });
    assert.deepEqual(hits.map(({ text }) => text).sort(), ["changed is a note", "kept is a note"]);
    const { copy } = await second.client.status();
    assert.equal(copy!.restored!.id, begun.id);
    assert.equal(copy!.restored!.removedAgain, 1);
    assert.deepEqual(
      copy!.restored!.notInIt.ids!.map(({ id }) => id),
      ["changed", "new"],
    );
    // The state before the restore is a snapshot too, and saves go on.
    assert.equal((await second.client.snapshots()).snapshots.length, 2);
    await second.client.put(note("later"));
    assert.deepEqual(await ids(second.client), ["changed", "kept", "later"]);
    // A removal of a document that only the restore's list names takes the name out of the copy.
    await second.client.remove(["new"]);
    const { count, ids: named } = (await second.client.status()).copy!.restored!.notInIt;
    assert.deepEqual([count, named], [2, undefined]);
    second.child.kill("SIGTERM");
    await second.closed;
  });

test("after a kill in the middle of a snapshot, the last whole one makes a new index that finds the same", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve, folder, flags } = await place(t);
  const first = await serve(await folder());
  await first.client.put(["a", "b", "c"].map((id) => note(id)));
  const query = { words: "note", limit: 10 };
  const found = (await first.client.find(query)).hits.map(({ id, score }) => [id, score]);
  const asked = ["--server", first.url, "--server-key-env", "GIDX_TEST_KEY", "--json"];
  assert.equal((await gidx([...asked, "snapshot"])).code, 0);
  await first.client.put(note("d"));
  await first.client.takeSnapshot();
  first.child.kill("SIGKILL");
  await first.closed;

  const args = ["restore", "latest", ...flags("new", "backup")];
  assert.notEqual((await gidx(args)).code, 0);
  const { code, stderr } = await gidx([...args, "--bring-back"]);
  assert.equal(code, 0, stderr);
  const second = await serve(await folder(), "new");
  const again = (await second.client.find(query)).hits.map(({ id, score }) => [id, score]);
  assert.deepEqual(again, found);
  second.child.kill("SIGTERM");
  await second.closed;
});
