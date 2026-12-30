import assert from "node:assert/strict";
import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { ADOPTING } from "../../src/index-format.ts";
import type { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer, configFile, keys } from "../helpers/access.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { killedInJob } from "../helpers/killed-server.ts";
import { ids, note, place, refused } from "../helpers/saved-in-copy.ts";
import { serveEnv } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const timeout = 600_000;

test("a save changes `current` once, and is answered and shown by a search only then", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, swaps, hold } = await place(t, true);
  const server = await serve();
  await server.client.put(note("a"));

  let before = swaps();
  const swap = hold((path) => path.endsWith("/current"));
  let answered = false;
  const saving = server.client.put(note("b")).then(() => {
    answered = true;
  });
  await swap.arrived;
  // The disk has the save. No search shows it, and searches go on.
  assert.deepEqual(await ids(server.client), ["a"]);
  assert.equal(await server.client.get({ id: "b" }), null);
  assert.equal((await server.client.find({ words: "lantern" })).hits.length, 1);
  const sending = await server.client.status();
  assert.equal(sending.documents, 1);
  assert.equal(sending.copy?.publishing, true);
  assert.equal(answered, false);
  swap.release();
  await saving;
  assert.equal((await server.client.status()).copy?.publishing, false);
  assert.deepEqual(await ids(server.client), ["a", "b"]);
  assert.equal(swaps(), before + 1);
  // A search reads the folder, and asks the bucket nothing.
  await server.copyClock("idle");
  const asked = s3.requests.length;
  for (let i = 0; i < 50; i++)
    assert.equal((await server.client.find({ words: "lantern" })).hits.length, 2);
  assert.equal(s3.requests.length, asked);

  // A removal and a patch: one change each, and no job to ask about.
  before = swaps();
  assert.deepEqual(await server.client.remove(["a"]).then(({ removed, job }) => [removed, job]), [
    1,
    undefined,
  ]);
  assert.equal(swaps(), before + 1);
  assert.deepEqual(await ids(server.client), ["b"]);

  // A job is in the copy when it is answered, and done once the copy has its documents.
  before = swaps();
  const { job } = await server.client.submit({ documents: note("queued") });
  assert.ok(swaps() > before);
  assert.equal((await waitForJob(server.client, job)).outcome, "committed");
  await server.lose();
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["b", "queued"]);
  assert.equal((await next.client.job(job)).outcome, "committed");
  await next.stop();
});

test("a save is published once, whole, while files are deleted from the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, swaps } = await place(t);
  // Holds the embedding, so that a save stays between its first write and its last.
  class Held extends ScriptedEmbedder {
    hold?: { began: () => void; go: Promise<void> };
    override async embedTexts(texts: string[]) {
      this.hold?.began();
      await this.hold?.go;
      return super.embedTexts(texts);
    }
  }
  const embedder = new Held();
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
    savedInCopy: true,
  };
  const store = { dir, copy };
  const index = await openIndex({ backend: "local", dir, store, embedder, fields: {} });
  t.after(() => index.close());
  await index.put(note("a"));
  const folder = (index as unknown as { store: LanceStore }).store.copy!;
  await until(async () => !folder["tidying"] && !folder["copy"]?.["work"].size);
  // The files that this save replaces are deleted after its answer, and that takes a while.
  const deleting = s3.stall("DELETE", "", false);
  await index.put(note("b"));
  await deleting.began;
  const before = swaps();
  const began = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  embedder.hold = { began: began.resolve, go: go.promise };
  const saving = index.put(note("c"));
  await began.promise;
  // The folder looks each second for what is left to publish.
  folder["look"]();
  folder["look"]();
  assert.equal(folder["reaching"], 0);
  assert.equal(swaps(), before);
  go.resolve();
  await saving;
  assert.equal(swaps(), before + 1);
});

test("a job makes at most two requests to the bucket for each short document, and a search after it none", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t, true);
  const server = await serve();
  await server.client.put(note("first"));
  // Include the deletes that follow the job's publish.
  const silent = async () => {
    await server.copyClock("idle");
    return s3.requests.length;
  };
  const before = await silent();
  const documents = Array.from({ length: 100 }, (_, i) => note(`short-${i}`));
  const { job } = await server.client.submit({ documents });
  assert.equal((await waitForJob(server.client, job)).committed, documents.length);
  const after = await silent();
  t.diagnostic(`${after - before} requests for ${documents.length} documents`);
  assert.ok(after - before <= 2 * documents.length, `${after - before} requests`);
  for (let i = 0; i < 20; i++)
    assert.equal((await server.client.find({ words: "lantern", limit: 5 })).hits.length, 5);
  assert.equal(s3.requests.length, after);
  await server.stop();
});

test("a server lost with its disk inside a job loses none of its documents", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve } = await place(t);
  await killedInJob(async () => {
    const { client, lose } = await serve();
    return { client, kill: lose };
  });
});

test("searches go on while the first save with a new field waits for its copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve, hold } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));
  await old.stop();

  const server = await serve(["--config", await configFile({ fields: { topic: "string" } })]);
  const swap = hold((path) => path.endsWith("/current"));
  const saving = server.client.put({ ...note("b"), fields: { topic: "light" } });
  await swap.arrived;
  assert.deepEqual(await ids(server.client), ["a"]);
  const query = {
    words: "lantern",
    filter: [{ field: "topic", op: "=" as const, value: "light" }],
  };
  assert.equal((await server.client.find(query)).hits.length, 0);
  swap.release();
  await saving;
  assert.deepEqual(
    (await server.client.find(query)).hits.map(({ id }) => id),
    ["b"],
  );
});

test("a server whose copy another took over confirms nothing more", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve, hold } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));

  // It stalls in a save, and another server starts meanwhile: that one changes `current` first.
  const swap = hold((path) => path.endsWith("/current"));
  const late = refused(old.client.put(note("late")));
  await swap.arrived;
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["a"]);
  await next.client.put(note("b"));

  // It wakes: its change of `current` is refused, and so is the save.
  swap.release();
  assert.equal((await late).code, "store_locked");
  assert.equal((await refused(old.client.put(note("later")))).code, "store_locked");
  assert.equal((await refused(old.client.remove(["a"]))).code, "store_locked");
  assert.equal((await old.client.status()).copy?.writer, false);
  assert.equal((await fetch(`${old.url}/writez`)).status, 503);
  await old.stop();

  // Nothing of the new one was deleted by the old.
  await next.client.put(note("c"));
  await next.lose();
  const third = await serve();
  assert.deepEqual(await ids(third.client), ["a", "b", "c"]);
  await third.stop();
});

test("a server starts again on its folder, also one that a killed start left half restored", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve } = await place(t);
  const first = await serve();
  await first.client.put(["a", "b"].map(note));
  first.child.kill("SIGKILL");
  await first.closed;

  const again = await serve([], first.dir);
  assert.deepEqual(await ids(again.client), ["a", "b"]);
  await again.client.put(note("c"));
  again.child.kill("SIGKILL");
  await again.closed;

  // What a start that is killed while it restores leaves: its note, no ledger yet, and not every file.
  await writeFile(join(first.dir, ADOPTING), "");
  for (const name of await readdir(first.dir))
    if (name.startsWith("ledger.db")) await rm(join(first.dir, name));
  const tables = (await readdir(first.dir)).filter((name) => name.endsWith(".lance"));
  await rm(join(first.dir, tables[0]!, "data"), { recursive: true });
  const third = await serve([], first.dir);
  assert.deepEqual(await ids(third.client), ["a", "b", "c"]);
  await third.client.put(note("d"));
  assert.deepEqual(await ids(third.client), ["a", "b", "c", "d"]);
  await third.stop();
});

test("a server that took the copy over answers searches before its first publish, and a save after it", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, hold, current } = await place(t);
  const first = await serve();
  await first.client.put(["a", "b"].map(note));
  await first.lose();
  // What the lost server had still to delete: the copy names it no more.
  const left = "copy/ledger/left.base";
  await s3.put(left, Buffer.from("removed"));
  const holds = async () => (await fetch(`${s3.url}/${left}`)).ok;

  const base = hold((path) => path.endsWith(".base"));
  const next = await serve();
  assert.deepEqual(await ids(next.client), ["a", "b"]);
  // Its ledger goes up by itself, with no save.
  await base.arrived;
  let answered = false;
  const saving = next.client.put(note("c")).then(() => {
    answered = true;
  });
  await until(async () => (await next.client.status()).copy?.lacking === 1);
  assert.deepEqual(await ids(next.client), ["a", "b"]);
  assert.equal(answered, false);
  // Until that is deleted, no removal is complete.
  assert.equal(await holds(), true);
  assert.equal((await next.client.status()).removal?.complete, false);
  base.release();
  await saving;
  await until(async () => (await next.client.status()).removal?.complete === true);
  assert.equal(await holds(), false);
  assert.notEqual((await current())!.ledger.through, undefined);
  await next.lose();
  const third = await serve();
  assert.deepEqual(await ids(third.client), ["a", "b", "c"]);
  await third.stop();
});

test("a save after a takeover is answered while the bucket still deletes what nothing names", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const first = await serve();
  await first.client.put(note("a"));
  await first.lose();
  // What the lost server sent and never named.
  const stray = "copy/ledger/stray.base.1";
  await s3.put(stray, Buffer.from("x"));

  const begun = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  t.after(() => held.resolve());
  s3.onDelete(async (path) => {
    if (path !== `/${stray}`) return;
    begun.resolve();
    await held.promise;
  });
  const next = await serve();
  await begun.promise;
  await next.client.put(note("b"));
  assert.deepEqual(await ids(next.client), ["a", "b"]);
  const there = async () => (await fetch(`${s3.url}/${stray}`)).ok;
  assert.equal(await there(), true);
  held.resolve();
  await until(async () => !(await there()));
  await next.lose();
  const third = await serve();
  assert.deepEqual(await ids(third.client), ["a", "b"]);
  await third.stop();
});

test("a removal of a document that a restore left out is answered once the bucket has let go of its name", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const backup = ["--backup", `${s3.root}/backup`];
  const first = await serve(backup);
  await first.client.put(note("kept"));
  const id = await first.client.takeSnapshot();
  await until(async () => (await first.client.snapshots()).snapshots.some((s) => s.id === id));
  await first.client.put(note("left-out"));
  await first.client.restoreSnapshot(id);
  await first.closed;

  const second = await serve(backup);
  await second.client.put(note("later"));
  await until(async () => (await second.client.status()).removal?.complete === true);
  const deleting = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  s3.onDelete(async () => {
    deleting.resolve();
    await held.promise;
  });
  let answered = false;
  const removing = second.client.remove(["left-out"]).then(() => {
    answered = true;
  });
  await deleting.promise;
  // The new base has landed, and the old one still names the document.
  assert.equal((await second.client.status()).removal?.complete, false);
  assert.equal(answered, false);
  held.resolve();
  await removing;
  assert.deepEqual((await second.client.status()).removal?.complete, true);
  await second.stop();
});

test("a server on another place for the index is one of its own beside the first, and goes back to an older index", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));

  // An update that moves the index: the new server follows nothing, and writes from its start.
  const moved = await serve([], undefined, "copy-2");
  assert.equal((await fetch(`${moved.url}/writez`)).status, 200);
  if (process.platform !== "win32") moved.child.kill("SIGUSR2");
  await moved.client.put(note("new"));
  assert.deepEqual(await ids(moved.client), ["new"]);
  // The old one answers and takes saves until it is stopped, into its own place.
  await old.client.put(note("b"));
  assert.deepEqual(await ids(old.client), ["a", "b"]);
  await old.stop();
  await moved.client.put(note("newer"));
  await moved.lose();

  // Going back: a server on the first place holds the index as the old one left it.
  const back = await serve();
  assert.deepEqual(await ids(back.client), ["a", "b"]);
  await back.client.put(note("c"));
  await back.stop();
  const again = await serve([], undefined, "copy-2");
  assert.deepEqual(await ids(again.client), ["new", "newer"]);
  await again.stop();
});

test("saves made together share a change of `current`", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const { url } = await serveEnv(t, {
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
    GROVEINDEX_INDEX: dir,
    GROVEINDEX_COPY: `${s3.root}/copy`,
    GROVEINDEX_COPY_ENDPOINT: s3.endpoint,
    GROVEINDEX_SAVED_IN_COPY: "true",
    GROVEINDEX_CONFIG_JSON: JSON.stringify({ keys }),
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    AWS_SESSION_TOKEN: undefined,
  });
  const client = new GroveIndexClient({ url, key: bearer, retries: 0 });
  await client.put(note("a"));

  // Four saves while a change of `current` is under way: they wait in turn, and share the next.
  const swaps = () =>
    s3.puts.filter(({ key, status }) => key === "copy/current" && status === 200).length;
  const before = swaps();
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  // Each one: a change that gets no answer in five seconds is sent again.
  s3.onPut(async (path) => {
    if (!path.endsWith("/current")) return;
    arrived.resolve();
    await held.promise;
  });
  const one = client.put(note("b"));
  await arrived.promise;
  const more = ["c", "d", "e", "f"].map((id) => client.put(note(id)));
  await until(async () => (await client.status()).copy?.lacking === 5);
  held.resolve();
  await Promise.all([one, ...more]);
  s3.onPut(undefined);
  assert.equal(swaps(), before + 2);
  assert.deepEqual(await ids(client), ["a", "b", "c", "d", "e", "f"]);
});

test("an index opens its tables again while searches read them", { timeout }, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const index = (await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  await index.put(note("a"));
  let reading = true;
  const searches = [1, 2, 3, 4].map(async () => {
    while (reading) {
      const { hits } = await index.find({ words: "lantern", limit: 50 });
      assert.deepEqual(
        hits.map(({ id }) => id),
        ["a"],
      );
    }
  });
  try {
    for (let n = 0; n < 50; n++) {
      index.reopen();
      await sleep(2);
    }
  } finally {
    reading = false;
  }
  await Promise.all(searches);
});

test("an index is reset while searches read its tables", { timeout }, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const index = (await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
  })) as LocalIndex;
  t.after(() => index.close());
  const { store } = index as unknown as { store: LanceStore };
  let reading = true;
  // A search that reads a table while it is dropped can fail; the reset itself never does.
  const searches = Array.from({ length: 16 }, async () => {
    while (reading) await index.find({ words: "lantern", limit: 50 }).catch(() => {});
  });
  try {
    for (let n = 0; n < 6; n++) {
      await index.put(note("a"));
      await store.reset({ keepVectors: false });
    }
  } finally {
    reading = false;
  }
  await Promise.all(searches);
  await index.put(note("b"));
  assert.deepEqual(
    (await index.find({ words: "lantern", limit: 50 })).hits.map(({ id }) => id),
    ["b"],
  );
});

test("a table that a search was opening when the tables were replaced is not kept", {
  timeout,
}, async (t) => {
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const open = async () =>
    (await openIndex({ backend: "local", dir, embedder, fields: {} })) as LocalIndex;
  const writer = await open();
  await writer.put(note("a"));
  await writer.close();
  const index = await open();
  t.after(() => index.close());
  const store = (index as unknown as { store: LanceStore }).store as unknown as {
    openTable(name: string): Promise<unknown>;
    missing(table: unknown): Promise<string[]>;
    layout: { rowsName: string };
  };
  const { missing } = store;
  const opening = Promise.withResolvers<void>();
  const go = Promise.withResolvers<void>();
  store.missing = async function (table) {
    opening.resolve();
    await go.promise;
    return missing.call(this, table);
  };
  const { rowsName } = store.layout;
  const before = store.openTable(rowsName);
  await opening.promise;
  index.reopen();
  go.resolve();
  assert.notEqual(await store.openTable(rowsName), await before);
});

test("a bucket that holds an index of an older version is refused", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const lease = `${s3.url}/copy/_groveindex/lease.json`;
  assert.equal((await fetch(lease, { method: "PUT", body: "{}" })).status, 200);
  await assert.rejects(serve(), /older version.*\n?.*Build the index again/s);
});
