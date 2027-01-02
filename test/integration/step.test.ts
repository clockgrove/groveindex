import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import type { Table } from "@lancedb/lancedb";
import * as lancedb from "@lancedb/lancedb";
import { Field, FixedSizeList, Float32, Schema, Utf8 } from "apache-arrow";
import protobuf from "protobufjs";
import { refuseNetworkDrive } from "../../src/durable.ts";
import { versionOf } from "../../src/lance-files.ts";
import { LanceStore, type LanceStoreOptions } from "../../src/lance-store.ts";
import { pruneTable } from "../../src/lance-store/compact.ts";
import { lock, lockPath, tryLock } from "../../src/ledger-lock.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { type CachedVector, VECTOR_COLUMN_PREFIX, type Row } from "../../src/store.ts";
import { cleanupLast, sizeOf, tempDir } from "../helpers/fixture.ts";
import { until } from "../helpers/until.ts";

const timeout = 600_000;

/** How a killed program ends. Windows reports an exit code in place of the signal. */
const KILLED = process.platform === "win32" ? [1, null] : [null, "SIGKILL"];

async function folder(t: TestContext) {
  const dir = await tempDir("step");
  cleanupLast(t, dir);
  return dir;
}

/** One program's index on the folder. */
async function program(
  t: TestContext,
  dir: string,
  o: Partial<LanceStoreOptions> & { embedder?: ScriptedEmbedder; removeSecrets?: boolean } = {},
) {
  const { embedder = new ScriptedEmbedder(), removeSecrets, ...options } = o;
  const store = await LanceStore.open(dir, { embedders: [embedder], fields: {}, ...options });
  const index = await LocalIndex.open({
    store,
    embedder,
    fields: options.fields ?? {},
    dir,
    removeSecrets,
  });
  t.after(() => index.close());
  return { index, store, ledger: await store.ledger(true) };
}

/**
 * Mocks the time and the timers set from now on. A worker that an earlier test's conversion left
 * waiting has a real timer that ends it, and a save that takes this worker must still clear that one.
 */
function mockClock(t: TestContext) {
  const real = globalThis.clearTimeout;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const mocked = globalThis.clearTimeout;
  t.mock.method(globalThis, "clearTimeout", (timer?: NodeJS.Timeout) => {
    real(timer);
    mocked(timer);
  });
  // LanceDB dates files on the real clock, and a busy machine can take long to write them. This
  // moves the mocked clock on by the real time that has passed.
  let followed = performance.now();
  return () => {
    const passed = Math.ceil(performance.now() - followed);
    followed += passed;
    t.mock.timers.tick(passed);
  };
}

/** Another program on the folder, as test/helpers/saver.ts describes. */
function saver(t: TestContext, dir: string, ...args: string[]) {
  const child = spawn(
    process.execPath,
    [join(import.meta.dirname, "../helpers/saver.ts"), dir, ...args],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const lines: string[] = [];
  createInterface(child.stdout).on("line", (line) => lines.push(line));
  const ended = once(child, "exit") as Promise<[number | null, NodeJS.Signals | null]>;
  t.after(async () => {
    child.kill("SIGKILL");
    await ended;
  });
  return {
    child,
    ended,
    /** Resolves once the program has said this line. */
    said: (line: string) => until(async () => lines.includes(line)),
  };
}

const note = (id: string, text = `${id} is a note about a lantern`) => ({ id, markdown: text });
const ids = async (index: LocalIndex) =>
  (await index.list({ limit: 1000 })).documents.map((d) => d.id).sort();

/** The documents table of the folder, as a program of its own reads it. */
async function documents(dir: string) {
  const db = await lancedb.connect(dir, { readConsistencyInterval: 0 });
  const name = (await db.tableNames()).find((table) => table.startsWith("documents_"));
  return db.openTable(name!);
}

const outsideTextIndex = async (dir: string) => {
  const table = await documents(dir);
  const text = (await table.listIndices()).find(({ columns }) => columns[0] === "_searchText");
  return (await table.indexStats(text!.name))!.numUnindexedRows;
};

for (const at of ["before", "after"])
  test(`a program killed ${at} a step's commit loses no save and repeats none`, {
    timeout,
  }, async (t) => {
    const dir = await folder(t);
    const killed = saver(t, dir, "put", "s", "3", `${at}:1`);
    await killed.said("saved s0");
    assert.deepEqual(await killed.ended, KILLED);

    const { index, ledger } = await program(t, dir);
    // The save that got its answer is there, and the next program finishes the one that got none.
    assert.equal((await index.get({ id: "s0" }))?.id, "s0");
    assert.deepEqual((await index.put(note("t"))).writtenIds, ["t"]);
    await until(async () => ledger.waiting().length === 0);
    assert.deepEqual(await ids(index), ["s0", "s1", "t"]);
    // Each document's rows are there once: the step ran twice with the same result.
    const table = await documents(dir);
    const rows = (id: string) => table.countRows(`path = '${id}'`);
    assert.equal(await rows("s1"), await rows("s0"));
    assert.equal(
      (await index.find({ words: "s1" })).hits.filter(({ id }) => id === "s1").length,
      1,
    );
  });

for (const at of ["before", "between", "after"])
  test(`a program killed ${at} the write and the record of a commit that several callers share loses no save`, {
    timeout,
  }, async (t) => {
    const dir = await folder(t);
    const killed = saver(t, dir, "group", at);
    await killed.said("saved kept");
    assert.deepEqual(await killed.ended, KILLED);

    const { index, ledger } = await program(t, dir);
    const found = async () =>
      (await index.find({ words: "lantern", limit: 50 })).hits.map(({ id }) => id).sort();
    // The answered save is there. Each of the others is there whole or not at all, and the
    // three together: one commit carried them.
    const held = await ids(index);
    assert.deepEqual(held, at === "before" ? ["kept"] : ["g0", "g1", "g2", "kept"]);
    assert.deepEqual(await found(), held);
    // The next program finishes what got no answer, and writes nothing twice.
    assert.deepEqual((await index.put(note("t"))).writtenIds, ["t"]);
    await until(async () => ledger.waiting().length === 0);
    assert.deepEqual(await ids(index), ["g0", "g1", "g2", "kept", "t"]);
    assert.deepEqual(await found(), ["g0", "g1", "g2", "kept", "t"]);
    const table = await documents(dir);
    for (const id of ["g0", "g1", "g2"])
      assert.equal(await table.countRows(`path = '${id}'`), await table.countRows("path = 'kept'"));
  });

for (const input of ["secret", "patched", "bytes"])
  test(`a job recovers its secret count after the disk commit (${input})`, {
    timeout,
  }, async (t) => {
    const dir = await folder(t);
    assert.deepEqual(await saver(t, dir, "job", "after", input).ended, KILLED);
    const { index, ledger } = await program(t, dir, {
      removeSecrets: input !== "secret",
      fields: input === "patched" ? { size: "number" } : {},
    });
    const job = ledger.waiting()[0]!.job;
    const jobs = await index.jobs();
    jobs.start();
    const done = await jobs.wait(job);
    assert.equal(done.committed, 2);
    assert.equal(done.secretsRemoved, 1);
  });

test("a program killed while it prepares a job loses none of it, and its finished document is not embedded again", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  assert.deepEqual(await saver(t, dir, "job", "prepare").ended, KILLED);

  const embedder = new ScriptedEmbedder();
  const asked: string[] = [];
  const embedTexts = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    asked.push(...texts);
    return embedTexts(texts);
  };
  const { index, ledger } = await program(t, dir, { embedder });
  (await index.jobs()).start();
  await until(async () => ledger.backlog().waiting === 0);
  assert.deepEqual(await ids(index), ["first", "second"]);
  assert.ok(asked.some((text) => text.includes("second")));
  assert.deepEqual(
    asked.filter((text) => text.includes("first")),
    [],
  );
});

/** The vectors that go to the folder's vector cache, by write, without the canary. */
function cacheWrites(store: LanceStore) {
  const writes: string[][] = [];
  const note = (vectors: CachedVector[]) => {
    const keys = vectors.filter(({ view }) => view !== "#canary").map(({ sha256 }) => sha256);
    if (keys.length) writes.push(keys);
  };
  // Alone, or at the same time as a commit.
  const together = store.cacheTogether.bind(store);
  store.cacheTogether = async (vectors) => {
    note([...vectors.values()].flat());
    return together(vectors);
  };
  const withSave = store.cacheWithSave.bind(store);
  store.cacheWithSave = async (embedder, vectors) => {
    note(vectors);
    return withSave(embedder, vectors);
  };
  return writes;
}

for (const hosted of [false, true])
  test(`a job writes the vectors of short documents to the vector cache ${hosted ? "one by one when a hosted model made them" : "in groups"}`, {
    timeout,
  }, async (t) => {
    const { index, store } = await program(t, await folder(t));
    const writes = cacheWrites(store);
    let commits = 0;
    const stamped = store.stamped.bind(store);
    store.stamped = async (seqs, work) => {
      commits++;
      return stamped(seqs, work);
    };
    const jobs = await index.jobs();
    const saves = jobs as unknown as {
      now(): number;
      host: { hosted: boolean };
      priced(): Promise<void>;
    };
    // No document takes any time to make, however slow the machine is.
    saves.now = () => 0;
    if (hosted) {
      saves.host.hosted = true;
      saves.priced = async () => {};
    }
    const count = hosted ? 5 : 200;
    const documents = Array.from({ length: count }, (_, i) => note(`n${i}`));
    const { job } = await jobs.submit({ documents });
    assert.equal((await jobs.wait(job)).committed, count);
    // Beside each commit's own write: one for every document that a hosted model made, else one
    // for a step that takes no time.
    if (hosted) assert.equal(writes.length, count + commits);
    else assert.ok(writes.length <= 2 * commits, `${writes.length}, ${commits}`);
  });

test("a commit takes the documents that are made until they pass the size of one document", {
  timeout,
}, async (t) => {
  const { index, store } = await program(t, await folder(t));
  const commits: number[] = [];
  const stamped = store.stamped.bind(store);
  store.stamped = async (seqs, work) => {
    commits.push(seqs.size);
    return stamped(seqs, work);
  };
  const jobs = await index.jobs();
  Object.assign((jobs as unknown as { host: object }).host, { bodyLimit: 10_000 });
  const documents = Array.from({ length: 6 }, (_, i) => ({
    id: `n${i}`,
    markdown: `Note ${i} of a long day. `.repeat(200),
  }));
  const { job } = await jobs.submit({ documents });
  assert.equal((await jobs.wait(job)).committed, documents.length);
  const more = documents.map((doc) => ({ ...doc, id: `more-${doc.id}` }));
  await Promise.all(more.map((doc) => index.put(doc)));
  assert.ok(Math.max(...commits) <= 2, `${commits}`);
  assert.equal((await index.status()).documents, 12);
});

test("saves that wait keep the converted text of one document, and the others are converted again", {
  timeout,
}, async (t) => {
  const embedder = new ScriptedEmbedder();
  const { index } = await program(t, await folder(t), { embedder });
  const jobs = await index.jobs();
  Object.assign((jobs as unknown as { host: object }).host, { bodyLimit: 5_000 });
  const { prepared, waited } = jobs as unknown as {
    prepared: Map<number, unknown>;
    waited: Set<number>;
  };
  const go = Promise.withResolvers<void>();
  const embed = embedder.embedTexts.bind(embedder);
  embedder.embedTexts = async (texts) => {
    await go.promise;
    return embed(texts);
  };
  const saves = Array.from({ length: 4 }, (_, i) =>
    index.put({ id: `n${i}`, markdown: `Note ${i} of a long day. `.repeat(200) }),
  );
  await until(async () => waited.size === 4);
  assert.equal(prepared.size, 1);
  go.resolve();
  const written = (await Promise.all(saves)).flatMap(({ writtenIds }) => writtenIds);
  assert.deepEqual(written, ["n0", "n1", "n2", "n3"]);
  assert.equal(prepared.size, 0);
});

test("vectors of a job's document that is removed before they are written do not reach the vector cache", {
  timeout,
}, async (t) => {
  /** A job of `gone` and `stays`, with `gone` removed while `stays` is embedded. */
  const run = async (remove: boolean) => {
    const embedder = new ScriptedEmbedder();
    const { index, store } = await program(t, await folder(t), { embedder });
    const writes = cacheWrites(store);
    const embedTexts = embedder.embedTexts.bind(embedder);
    let removed: Promise<unknown> | undefined;
    embedder.embedTexts = async (texts) => {
      if (remove && texts.some((text) => text.includes("stays")))
        await (removed ??= index.remove("gone"));
      return embedTexts(texts);
    };
    const jobs = await index.jobs();
    const { job } = await jobs.submit({ documents: [note("gone"), note("stays")] });
    await jobs.wait(job);
    assert.deepEqual(await ids(index), remove ? ["stays"] : ["gone", "stays"]);
    return new Set(writes.flat());
  };
  const both = await run(false);
  const one = await run(true);
  // Only what `stays` alone is made of was written: nothing of `gone`.
  assert.ok(one.size > 0 && one.size < both.size);
  const alone = async () => {
    const { index, store } = await program(t, await folder(t));
    const writes = cacheWrites(store);
    const jobs = await index.jobs();
    await jobs.wait((await jobs.submit({ documents: [note("stays")] })).job);
    return new Set(writes.flat());
  };
  assert.deepEqual(one, await alone());
});

test("the next step finishes a reset that was killed while it dropped a table", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  assert.deepEqual(await saver(t, dir, "reset").ended, KILLED);
  const tables = async () => (await readdir(dir)).filter((name) => name.endsWith(".lance"));
  const left = await tables();
  assert.ok(left.some((name) => name.startsWith("documents_")));
  const { index, store } = await program(t, dir);
  assert.deepEqual(await ids(index), []);
  await (await store.hold()).release();
  assert.deepEqual(await tables(), ["index_format.lance"]);
  assert.deepEqual((await index.put(note("new"))).writtenIds, ["new"]);
  assert.deepEqual(await ids(index), ["new"]);

  // A documents table that is gone without a reset is damage, and a rebuild starts it again.
  await index.close();
  const [documents] = (await tables()).filter((name) => name.startsWith("documents_"));
  await rm(join(dir, documents!), { recursive: true });
  const damaged = await program(t, dir);
  await assert.rejects(damaged.index.find({ words: "lantern" }), { code: "store_corrupt" });
  await assert.rejects(damaged.index.put(note("more")), { code: "store_corrupt" });
  await damaged.index.sync({ documents: [], rebuild: true });
  assert.deepEqual((await damaged.index.put(note("more"))).writtenIds, ["more"]);
});

test("programs take turns on a folder, and the next one finishes what a killed one left", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  // Several programs open the same new folder at once.
  const opened = await Promise.all(
    Array.from({ length: 4 }, () => saver(t, dir, "open").ended.then(([status]) => status)),
  );
  assert.deepEqual(opened, [0, 0, 0, 0]);

  const { index, ledger } = await program(t, dir);
  assert.deepEqual((await index.find({ words: "lantern" })).hits, []);
  const other = saver(t, dir, "put", "k", "3", "hang:2");
  await other.said("committing");
  // A search finds what the other program saved, without opening the index again.
  const found = (await index.find({ words: "lantern" })).hits.map(({ id }) => id).sort();
  assert.deepEqual(found, ["k0", "k1"]);

  // The other program holds the step lock, with k2 taken. A save here waits for it.
  const mine = index.put(note("mine"));
  await until(async () => ledger.waiting().length === 2);
  other.child.kill("SIGKILL");
  await other.ended;
  assert.deepEqual((await mine).writtenIds, ["mine"]);
  await until(async () => ledger.waiting().length === 0);
  assert.deepEqual(await ids(index), ["k0", "k1", "k2", "mine"]);

  // A save that waits past the lock's timeout fails, and is not done later.
  const hurried = await program(t, dir, { lockTimeoutMs: 200 });
  const holder = await lock(dir, "step");
  await assert.rejects(hurried.index.put(note("late")), { code: "store_locked" });
  holder.release();
  assert.deepEqual((await index.put(note("after"))).writtenIds, ["after"]);
  assert.deepEqual(await ids(index), ["after", "k0", "k1", "k2", "mine"]);
});

test("upkeep that fails blocks no later write", { timeout }, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put(note("first"));
  const upkeep = store as unknown as {
    lostUpkeep: boolean;
    eraseDue(): Promise<boolean>;
    eraseNow(): Promise<void>;
  };
  let failed = 0;
  upkeep.eraseDue = async () => true;
  upkeep.eraseNow = async () => {
    failed++;
    throw new Error("the upkeep failed");
  };
  // Beside the saves, and alone under the step lock: a failure leaves neither lock held.
  for (const alone of [false, true]) {
    upkeep.lostUpkeep = alone;
    store.upkeepSoon();
    await store.idle();
    assert.equal(failed, alone ? 2 : 1);
    for (const name of ["step", "upkeep"] as const) tryLock(dir, name)!.release();
    await index.put(note(`after-${alone}`));
  }
  assert.equal((await index.list()).documents.length, 3);
});

test("more rows may wait outside the text index of a large table", { timeout }, async (t) => {
  const { store } = await program(t, await folder(t));
  const due = async (indexed: number, waiting: number) => {
    const table = {
      listIndices: async () => [{ name: "text", columns: ["_searchText"] }],
      indexStats: async () => ({ numIndexedRows: indexed, numUnindexedRows: waiting }),
    };
    const mock = t.mock.method(store as never, "table" as never, async () => table);
    const found = await store["behindIndex"]();
    mock.mock.restore();
    return found !== undefined;
  };
  assert.deepEqual([await due(1_000, 500), await due(1_000, 501)], [false, true]);
  assert.deepEqual([await due(398_000, 2_000), await due(398_000, 2_100)], [false, true]);
});

test("saves go on beside the upkeep, in one program and across two", { timeout }, async (t) => {
  const dir = await folder(t);
  const { index, store, ledger } = await program(t, dir);
  const names = ["a", "b", "c", "d", "e"];
  await index.put(note("first"));
  const table = await documents(dir);
  const before = await table.version();
  for (const id of names) await index.put(note(id));
  await store.idle();
  // One commit for each save, and no upkeep while few rows are outside the text index.
  await table.checkoutLatest();
  assert.equal((await table.version()) - before, names.length);
  assert.ok((await outsideTextIndex(dir)) >= names.length);

  // Many rows outside the text index make the upkeep due. One that lost a commit to a save runs
  // alone: it waits for the step lock, and a save that came later waits behind it.
  const [hit] = await store.query({ vectors: true, limit: 1 });
  const row = hit!.row;
  await store.upsert(
    Array.from({ length: 501 }, (_, i) => ({
      ...(row as Row),
      key: `bulk-${i}`,
      id: `bulk-${i}`,
      path: `bulk-${i}`,
      tree: "bulk",
    })),
  );
  const held = await lock(dir, "step");
  const upkeep = store as unknown as { lostUpkeep: boolean; yielding: Set<unknown> };
  upkeep.lostUpkeep = true;
  store.upkeepSoon();
  await until(async () => upkeep.yielding.size > 0);
  assert.ok((await outsideTextIndex(dir)) > 500);
  const behind = index.put(note("behind"));
  await until(async () => ledger.waiting().length === 1);
  held.release();
  assert.deepEqual((await behind).writtenIds, ["behind"]);
  await store.idle();
  assert.ok((await outsideTextIndex(dir)) < 100);

  // Removals wait for one upkeep call together. It runs beside the saves of this program and of
  // another, and none of them fails or is lost.
  for (const id of ["a", "b", "c"]) await index.remove(id);
  await store.idle();
  // One that loses its commits to a save, or its turn to the other program, starts again.
  const rewritten: string[][] = [];
  const inner = store as unknown as { rewrite: (typeof store)["rewrite"] };
  const rewrite = inner.rewrite.bind(store);
  inner.rewrite = async (...args) => {
    const done = await rewrite(...args);
    if (done !== false)
      rewritten.push(args[1].flatMap(({ ids }) => Object.values(ids ?? {}).flat()).sort());
    return done;
  };
  const other = saver(t, dir, "put", "o", "8");
  await other.said("saved o0");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 180_000 });
  store.upkeepSoon();
  for (let i = 0; i < 8; i++) await index.put(note(`m${i}`));
  assert.deepEqual(await other.ended, [0, null]);
  await store.idle();
  assert.deepEqual(rewritten, [["a", "b", "c"]]);
  const kept = await ids(index);
  for (let i = 0; i < 8; i++) assert.ok(kept.includes(`m${i}`) && kept.includes(`o${i}`), `${i}`);
  assert.equal(kept.length, 3 + 16 + 1);
  // The replaced files go at the next look, once no search can be reading them.
  t.mock.timers.tick(180_000);
  assert.deepEqual(await index.finishRemoval(), { complete: true });
});

test("an erasure that lost a commit to a save keeps the saves waiting only while it writes rows again", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir, { lockTimeoutMs: 5_000 });
  await index.put(["a", "b", "c"].map((id) => note(id)));
  await index.remove("a");
  await store.idle();
  const inner = store as unknown as {
    lostUpkeep: boolean;
    rework(table: unknown, step: object): Promise<void>;
  };
  const rework = inner.rework.bind(store);
  const files: boolean[] = [];
  let saved = 0;
  inner.rework = async (table, step) => {
    if ("files" in step) files.push(tryLock(dir, "step") === undefined);
    // A save that waited for the upkeep would fail with `store_locked`.
    if ("index" in step && !saved++) await index.put(note("beside"));
    await rework(table, step);
  };
  inner.lostUpkeep = true;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 180_000 });
  store.upkeepSoon();
  await store.idle();
  assert.ok(saved > 0);
  assert.ok(files.length > 0 && files.every(Boolean));
  assert.equal(inner.lostUpkeep, false);
  assert.deepEqual(await ids(index), ["b", "beside", "c"]);
});

test("a later erasure after a conflict still releases the lock during indexing", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put(["a", "b", "c"].map((id) => note(id)));
  await index.remove("a");
  await store.idle();
  const inner = store as unknown as {
    lostUpkeep: boolean;
    rework(table: unknown, step: object): Promise<void>;
  };
  const rework = inner.rework.bind(store);
  const indexing: boolean[] = [];
  let lost = false;
  inner.rework = async (table, step) => {
    if (lost && "index" in step) {
      const free = tryLock(dir, "step");
      indexing.push(!!free);
      free?.release();
    }
    if (!lost) {
      lost = true;
      throw new Error("Retryable commit conflict for version 9");
    }
    await rework(table, step);
  };
  inner.lostUpkeep = true;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 180_000 });
  store.upkeepSoon();
  await store.idle();
  store.upkeepSoon();
  await store.idle();
  assert.ok(indexing.length > 0 && indexing.every(Boolean));
  assert.equal(inner.lostUpkeep, false);
  assert.deepEqual(await ids(index), ["b", "c"]);
});

test("the next upkeep deletes the files of one that failed or was killed", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  for (const id of ["a", "b", "c"]) await index.put(note(id));
  await store.idle();
  const { rowsName } = store["layout"];
  // As LanceDB does: the merged files are written, and then the commit fails.
  const stray = join(dir, `${rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  for (const reason of ["Retryable commit conflict for version 9", "No space left on device"]) {
    await store["tend"](true);
    const table = (await store["table"](rowsName, "read"))!;
    const failed = t.mock.method(table, "optimize", async () => {
      failed.mock.restore();
      await writeFile(stray, "merged");
      throw new Error(reason);
    });
    await store["tend"](true).catch(() => {});
    assert.ok(existsSync(stray), reason);
    await store["tend"](true);
    assert.ok(!existsSync(stray), reason);
  }
  await index.close();
  await writeFile(stray, "merged");
  const next = await program(t, dir);
  // Beside a save of this program: its files have no version yet either.
  const saving = await next.store.hold();
  const upkeep = next.store["tend"](true);
  await sleep(100);
  assert.ok(existsSync(stray), "a save holds the lock");
  await saving.release();
  await upkeep;
  assert.ok(!existsSync(stray), "killed");
  assert.deepEqual(await ids(next.index), ["a", "b", "c"]);
});

test("replaced files go once they have waited, also when nothing changes any more", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  // Before the first save, which already sets a time for the look after it.
  mockClock(t);
  const notes = Array.from({ length: 300 }, (_, i) => note(`n${i}`));
  await index.put(notes);
  await store.idle();
  const root = join(dir, `${store["layout"].rowsName}.lance`);
  const files = async () =>
    (await readdir(root, { recursive: true })).filter((file) => /^(data|_indices)\b/.test(file));
  const built = await files();
  // Too few rows for the text index to be behind, so no upkeep is due.
  await index.put(notes.map(({ id }) => note(id, `${id} is another note`)));
  await store.idle();
  assert.equal(await store["behindIndex"](), undefined);
  const [old] = built.filter((file) => /^data.*\.lance$/.test(file));
  t.mock.timers.tick(119_000);
  await store.idle();
  assert.ok((await files()).includes(old!), "it was replaced less than two minutes ago");
  // Each look comes two minutes after the one before.
  for (let n = 0; n < 3; n++) {
    t.mock.timers.tick(121_000);
    await store.idle();
  }
  assert.ok(!(await files()).includes(old!), "nothing reads it");
  assert.equal((await ids(index)).length, notes.length);
});

test("replaced files go also when the versions that replaced them were made in the same second", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  mockClock(t);
  const notes = Array.from({ length: 300 }, (_, i) => note(`n${i}`));
  await index.put(notes);
  await store.idle();
  const { rowsName } = store["layout"];
  const table = (await store["table"](rowsName, "read"))!;
  const data = join(dir, `${rowsName}.lance`, "data");
  // Each writes every row again. A busy machine can take longer than a second between the two.
  let replaced: string[];
  let apart: number;
  do {
    await table.update({ where: "true", valuesSql: { key: "key" } });
    replaced = await readdir(data);
    await table.update({ where: "true", valuesSql: { key: "key" } });
    const [last, before] = (await table.listVersions())
      .map(({ timestamp }) => timestamp.getTime())
      .sort((a, b) => b - a);
    apart = last! - before!;
  } while (apart >= 900);
  // The versions are dated by LanceDB's own clock, which the mocked one must have passed.
  t.mock.timers.tick(30 * 60_000);
  for (let n = 0; n < 3; n++) {
    await store.idle();
    t.mock.timers.tick(121_000);
  }
  await store.idle();
  const left = await readdir(data);
  assert.deepEqual(
    replaced.filter((file) => left.includes(file)),
    [],
  );
  assert.equal((await ids(index)).length, notes.length);
});

test("few replaced files go too once changes stop, and the look for them ends", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  mockClock(t);
  const looks = async (count: number) => {
    for (let n = 0; n < count; n++) {
      t.mock.timers.tick(121_000);
      await store.idle();
    }
  };
  await index.put(Array.from({ length: 300 }, (_, i) => note(`n${i}`)));
  await store.idle();
  await looks(4);
  const { rowsName } = store["layout"];
  const table = (await store["table"](rowsName, "read"))!;
  // LanceDB dates its versions by its own clock, which these looks have left behind.
  t.mock.timers.setTime(Date.now());
  const before = await table.version();
  await index.put(note("n0", "n0 is another note"));
  await store.idle();
  assert.ok((await table.listVersions()).some(({ version }) => version <= before));
  const used = (await table.stats()).totalBytes;
  assert.ok((await sizeOf(join(dir, `${rowsName}.lance`))) < 1.25 * used, "a small part of it");
  await looks(4);
  for (const name of [rowsName, "vectors"]) {
    const versions = await (await store["table"](name, "read"))!.listVersions();
    assert.equal(versions.length, 1, name);
  }
  assert.equal(store["lookTimer"], undefined);
  assert.equal((await ids(index)).length, 300);
});

test("a file that is replaced after the next look was set goes two minutes after that", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  const follow = mockClock(t);
  const notes = Array.from({ length: 300 }, (_, i) => note(`n${i}`));
  await index.put(notes);
  await store.idle();
  const data = join(dir, `${store["layout"].rowsName}.lance`, "data");
  const built = await readdir(data);
  // The replacement must come after the first look's cutoff, one second after the mocked clock began.
  await sleep(2000);
  follow();
  await index.put(notes.map(({ id }) => note(id, `${id} is another note`)));
  await store.idle();
  const kept = async () => (await readdir(data)).filter((file) => built.includes(file));
  t.mock.timers.tick(119_000);
  await store.idle();
  assert.ok((await kept()).length > 0, "it was replaced less than two minutes ago");
  // Two looks are half a minute apart at least.
  follow();
  t.mock.timers.tick(35_000);
  await store.idle();
  assert.deepEqual(await kept(), []);
});

test("what a lost upkeep left in a table beside goes with the next upkeep", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put(note("a"));
  await store["tend"](true);
  const layout = store.layoutOf([{ id: "next", revision: "1", dimension: 4 }]);
  await store.markBeside(layout);
  const { lacking } = await store.differences(layout.rowsName);
  const held = await store.hold();
  await store.putBeside(
    layout,
    await Promise.all(
      lacking.map(async (of) => ({ of, records: await store.rowsOf(of.tree, [of.path]) })),
    ),
  );
  await held.release();
  const table = (await store["table"](layout.rowsName, "read", layout))!;
  const stray = join(dir, `${layout.rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  const lost = t.mock.method(table, "optimize", async () => {
    lost.mock.restore();
    await writeFile(stray, "merged");
    throw new Error("Retryable commit conflict for version 9");
  });
  assert.equal(await store.indexBeside(layout), false);
  assert.ok(existsSync(stray));
  await store["tend"](true);
  assert.ok(!existsSync(stray));
});

test("a save needs room for the indexes as a deletion of replaced files left them", {
  timeout,
}, async (t) => {
  const { index, store } = await program(t, await folder(t));
  mockClock(t);
  await index.put(Array.from({ length: 45 }, (_, i) => note(`n${i}`)));
  await store.optimize();
  const before = (await store["measured"]()).indexes;
  await index.put(Array.from({ length: 15 }, (_, i) => note(`more${i}`)));
  await store.idle();
  // The deletion also takes the new rows into the indexes.
  t.mock.timers.tick(125_000);
  await store.idle();
  const { indexes } = await store["inUse"]();
  assert.ok(indexes > before);
  assert.equal((await store["measured"]()).indexes, indexes);
});

const Timestamp = protobuf.Root.fromJSON(
  protobuf.common.get("google/protobuf/timestamp.proto")!,
).lookupType("google.protobuf.Timestamp");
/** The tag of the field `timestamp`, number 7, in the manifest of Lance's `table.proto`. */
const TIMESTAMP = (7 << 3) | 2;

/** Has a version of a table say that it was made this many seconds later than it was. */
async function postdate(root: string, version: number, seconds: number) {
  const folder = join(root, "_versions");
  const names = (await readdir(folder)).filter((name) => /^\d+\.manifest$/.test(name));
  const file = join(folder, names.find((name) => versionOf(name) === BigInt(version))!);
  const bytes = await readFile(file);
  // The file's end says where the manifest is: four bytes of length, then the message.
  const at = Number(bytes.readBigUInt64LE(bytes.length - 16));
  const reader = protobuf.Reader.create(bytes.subarray(at + 4, at + 4 + bytes.readUInt32LE(at)));
  let tag = reader.uint32();
  for (; tag !== TIMESTAMP; tag = reader.uint32()) reader.skipType(tag & 7);
  const old = reader.bytes();
  const made = Timestamp.toObject(Timestamp.decode(old), { longs: Number });
  const later = Timestamp.encode({ ...made, seconds: made.seconds + seconds }).finish();
  assert.equal(later.length, old.length, "it fits in the place of the old one");
  bytes.set(later, at + 4 + reader.pos - old.length);
  await writeFile(file, bytes);
}

test("replaced files go also when the clock was set back before the last version was made", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const first = await program(t, dir);
  const notes = Array.from({ length: 30 }, (_, i) => note(`n${i}`));
  await first.index.put(notes);
  await first.store.optimize();
  const { rowsName } = first.store["layout"];
  const table = (await first.store["table"](rowsName, "read"))!;
  const replaced = await table.version();
  await table.update({ where: "true", valuesSql: { key: "key" } });
  const newest = await table.version();
  await first.index.close();
  await postdate(join(dir, `${rowsName}.lance`), replaced, 3600);

  const { index, store } = await program(t, dir);
  mockClock(t);
  // As in a program whose upkeep has run before.
  store["untidy"] = false;
  const versions = async () =>
    (await (await store["table"](rowsName, "read"))!.listVersions()).map((v) => ({
      version: v.version,
      at: v.timestamp.getTime(),
    }));
  const found = await versions();
  const at = (version: number) => found.find((v) => v.version === version)!.at;
  assert.ok(at(replaced) > at(newest));
  t.mock.timers.tick(60_000);
  store["lookDue"] = true;
  store.upkeepSoon();
  await store.idle();
  assert.ok(
    (await versions()).some(({ version }) => version === replaced),
    "a minute old",
  );
  for (let n = 0; n < 2; n++) {
    t.mock.timers.tick(121_000);
    await store.idle();
  }
  const left = await versions();
  assert.ok(!left.some(({ version }) => version <= replaced), JSON.stringify(left));
  assert.equal((await ids(index)).length, notes.length);
});

test("an upkeep that cannot run alone leaves its work, and the next one deletes a lost one's files", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir, { lockTimeoutMs: 200 });
  await index.put(note("a"));
  await store["tend"](true);
  // Rows that an upkeep takes into the indexes.
  await index.put([note("b"), note("c")]);
  await store.idle();
  const stray = join(dir, `${store["layout"].rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  await writeFile(stray, "merged");
  // As a reindex does that lost its commit to a save.
  store["untidy"] = true;
  mockClock(t);
  const saving = await lock(dir, "step");
  const files = async () =>
    (await readdir(dir, { recursive: true })).filter((file) => /\.lance\b/.test(file)).sort();
  const before = await files();
  await store["tend"](true);
  assert.deepEqual(await files(), before, "no upkeep writes or deletes beside the save");
  saving.release();
  // It comes by itself, with nothing else due.
  t.mock.timers.tick(32_000);
  await store.idle();
  assert.ok(!existsSync(stray));
});

test("a save that fails between table cleanups requests another sweep", { timeout }, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put(note("first"));
  await store.idle();
  await store.optimize();
  const table = (await store["table"](store.documentsTable, "read"))!;
  const optimize = table.optimize.bind(table);
  let sweeps = 0;
  t.mock.method(table, "optimize", async (options: Parameters<typeof optimize>[0]) => {
    if (options?.deleteUnverified) sweeps++;
    return optimize(options);
  });
  // Run the save after cleanup releases the documents table and before it takes the next lock.
  const tryHold = store.tryHold.bind(store);
  let failed = false;
  t.mock.method(store, "tryHold", async (work?: string) => {
    if (work === "upkeep" && sweeps === 1 && !failed) {
      t.mock.method(
        table,
        "mergeInsert",
        () => {
          throw new Error("interrupted write");
        },
        { times: 1 },
      );
      await assert.rejects(index.put(note("second")), /interrupted write/);
      failed = true;
    }
    return tryHold(work);
  });
  store["untidy"] = true;
  await store.optimize();
  assert.ok(failed);
  await store.optimize();
  assert.equal(sweeps, 2);
});

test("an upkeep that must run alone fails when the lock file cannot be used, and comes again", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put(note("a"));
  await store["tend"](true);
  const stray = join(dir, `${store["layout"].rowsName}.lance`, "data", `${"0".repeat(50)}.lance`);
  await writeFile(stray, "merged");
  store["untidy"] = true;
  mockClock(t);
  await writeFile(lockPath(dir, "step"), "damaged ".repeat(1024));
  await assert.rejects(store.optimize(), /file is not a database/);
  assert.ok(existsSync(stray));
  await rm(lockPath(dir, "step"));
  t.mock.timers.tick(32_000);
  await store.idle();
  assert.ok(!existsSync(stray));
});

test("replaced files go also from a table with a very long history", { timeout }, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  const follow = mockClock(t);
  await index.put(Array.from({ length: 30 }, (_, i) => note(`n${i}`)));
  await store.optimize();
  const { rowsName } = store["layout"];
  const table = (await store["table"](rowsName, "read"))!;
  const data = join(dir, `${rowsName}.lance`, "data");
  const replaced = await readdir(data);
  await table.update({ where: "true", valuesSql: { key: "key" } });
  // As a server of an earlier version leaves it, which deleted none.
  const past = 150_000;
  const old = Array.from({ length: past }, (_, i) => ({
    version: i + 1,
    timestamp: new Date(Date.now() - 86_400_000 + i),
    metadata: {},
  }));
  const listVersions = table.listVersions.bind(table);
  t.mock.method(table, "listVersions", async () => [
    ...old,
    ...(await listVersions()).map((v) => ({ ...v, version: v.version + past })),
  ]);
  follow();
  t.mock.timers.tick(125_000);
  await store.idle();
  store["lookDue"] = true;
  await store["tend"]();
  const left = await readdir(data);
  assert.deepEqual(
    replaced.filter((file) => left.includes(file)),
    [],
  );
});

test("a save needs room for the indexes in use also after one of them could not be built again", {
  timeout,
}, async (t) => {
  const { index, store } = await program(t, await folder(t));
  const notes = Array.from({ length: 45 }, (_, i) => note(`n${i}`));
  await index.put(notes);
  await store.optimize();
  await index.put(Array.from({ length: 15 }, (_, i) => note(`more${i}`)));
  await store.idle();
  const table = (await store["table"](store["layout"].rowsName, "read"))!;
  for (const work of ["rewrite", "upkeep"]) {
    const before = (await store["measured"]()).indexes;
    if (work === "rewrite") {
      // The child wrote the indexes, but the step failed before the new size was recorded.
      const inner = store as unknown as { rework(t: Table, step: object): Promise<void> };
      const rework = inner.rework.bind(store);
      const full = t.mock.method(inner, "rework", async (t: Table, step: object) => {
        await rework(t, step);
        if (t === table && "index" in step) throw new Error("No space left on device");
      });
      await index.remove("n0");
      await assert.rejects(store.erase({ now: true }), /No space left/);
      full.mock.restore();
    } else {
      // An upkeep that merges and then fails.
      await index.put(Array.from({ length: 15 }, (_, i) => note(`again${i}`)));
      const optimize = table.optimize.bind(table);
      const failed = t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
        failed.mock.restore();
        await optimize(o);
        throw new Error("No space left on device");
      });
      await store["measured"]();
      await assert.rejects(store["tend"](true), /No space left/);
    }
    const { indexes } = await store["inUse"]();
    assert.notEqual(indexes, before, work);
    assert.equal((await store["measured"]()).indexes, indexes, work);
  }
});

test("a deletion that writes a row for a vector index keeps the version that searches read", {
  timeout,
}, async (t) => {
  const db = await lancedb.connect(await folder(t));
  const vector = `${VECTOR_COLUMN_PREFIX}s`;
  const schema = new Schema([
    new Field("key", new Utf8(), false),
    new Field(vector, new FixedSizeList(8, new Field("item", new Float32(), true)), true),
  ]);
  const rows = (from: number, to: number, has: boolean) =>
    lancedb.makeArrowTable(
      Array.from({ length: to - from }, (_, i) => ({
        key: `k${from + i}`,
        [vector]: has ? [1, 2, 3, 4, 5, 6, 7, 8] : null,
      })),
      { schema },
    );
  const table = await db.createTable("rows", rows(0, 1000, true));
  const config = lancedb.Index.ivfRq({ distanceType: "cosine", numBits: 5, numPartitions: 4 });
  await table.createIndex(vector, { config });
  // LanceDB fails on these: none has a vector, and equal vectors leave a group of the index empty.
  await table.add(rows(1000, 1010, false));
  const read = await table.version();
  const searched = await db.openTable("rows");
  await searched.checkout(read);
  // As for a last version that has been in place long enough: all before it goes.
  await pruneTable(table, Date.now() + 1000);
  const left = (await table.listVersions()).map(({ version }) => version).sort((a, b) => a - b);
  assert.ok((await table.version()) > read + 1, "a row was written");
  assert.equal(left[0], read);
  assert.equal((await searched.query().toArray()).length, 1010);
});

test("only a separate optimization merges unrelated single saves after erasure", {
  timeout,
}, async (t) => {
  const { index, store } = await program(t, await folder(t));
  await index.put([note("a"), note("b")]);
  const files = async () => {
    const counts: number[] = [];
    for (const name of [store["layout"].rowsName, "vectors"]) {
      const { fragmentStats } = await (await store["table"](name, "read"))!.stats();
      counts.push(fragmentStats.numFragments);
    }
    return counts;
  };
  // Each save leaves a file. An erasure builds the indexes again, so no row ever waits for the upkeep.
  for (let n = 0; n < 34; n++) await index.put(note(`own-${n}`));
  assert.ok(Math.min(...(await files())) > 32);
  await index.remove("own-0");
  await store.erase({ removed: true });
  assert.ok(Math.min(...(await files())) > 32);
  await store.optimize();
  const left = await files();
  assert.ok(Math.max(...left) <= 2, `${left} files`);
  assert.equal((await ids(index)).length, 35);
});

test("a version replaced less than two minutes ago stays for its readers, and a removal is not complete before it goes", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put([note("a"), note("removed")]);
  await index.remove("removed");
  const removed = Date.now();
  await store.erase({ removed: true });
  const reader = await documents(dir);
  await reader.checkout(await reader.version());
  // LanceDB dates versions by its own clock and keeps those in the same second together.
  // Separate the reader's version from the one that replaces it.
  await sleep(1100);
  const replaced = Date.now();
  await sleep(10);
  await index.put(note("b"));
  await store.idle();
  t.mock.timers.enable({ apis: ["Date"], now: removed + 120_000 });
  await store.optimize();
  assert.equal((await store.erase()).complete, false);
  // The files with the removed document were replaced before those the reader has.
  t.mock.timers.setTime(replaced + 120_000);
  await store.optimize();
  assert.equal((await store.erase()).complete, true);
  assert.ok((await reader.query().toArray()).length > 0);
  t.mock.timers.setTime(replaced + 60 * 60_000);
  await store.optimize();
  await assert.rejects(reader.query().toArray());

  // A clock that was set back: the third version was replaced after the cutoff, not before it.
  const versions = [100, 300, 200, 310].map((at, i) => ({
    version: i + 1,
    timestamp: new Date(at * 1000),
  }));
  const table = { listVersions: async () => versions } as unknown as Table;
  const { first, before } = await store["staying"]("any", table, 300_000);
  assert.deepEqual([first, before], [3, 200_000]);
});

test("the upkeep waits for a program that writes while a long write of its own pauses", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const [{ store }, other] = [await program(t, dir), await program(t, dir)];
  const long = await store.hold();
  const asked = other.store.hold();
  await sleep(50);
  const paused = store.breathe();
  const writing = await asked;
  let free = false;
  const turn: Parameters<(typeof store)["alone"]>[0] = { held: undefined, did: [] };
  const upkeep = store["alone"](turn).then(async (alone) => {
    assert.ok(alone && free, "it has the lock, and only once the other program let go");
    turn.held?.release();
    await alone.release();
  });
  await sleep(100);
  free = true;
  await writing.release();
  await paused;
  assert.ok(store["slot"], "the long write can pause again");
  await long.release();
  await upkeep;
});

/** Two documents and a removed one, whose files a call of `erase` is to write again. */
async function removing(t: TestContext) {
  const dir = await folder(t);
  const { index, store } = await program(t, dir);
  await index.put([note("a"), note("b"), note("removed")]);
  await index.remove("removed");
  await store.idle();
  const own = store as unknown as {
    rewrite: (typeof store)["rewrite"];
    short: boolean;
    untidy: boolean;
  };
  return { dir, index, store, own, rewrite: own.rewrite.bind(store) };
}

test("a save winning an index commit does not restart the removal rewrite", {
  timeout,
}, async (t) => {
  const { dir, index, store, own } = await removing(t);
  const rewrites = t.mock.method(own, "rewrite");
  const inner = store as unknown as { rework(table: Table, step: object): Promise<void> };
  const rework = inner.rework.bind(store);
  let attempts = 0;
  t.mock.method(inner, "rework", async (table: Table, step: object) => {
    if ("index" in step && step.index === store.layout.rowsName) {
      const free = tryLock(dir, "step");
      assert.ok(free);
      free.release();
      if (++attempts === 1) {
        await index.put(note("beside"));
        throw new Error("Retryable commit conflict for version 9");
      }
    }
    await rework(table, step);
  });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 180_000 });
  store.upkeepSoon();
  await store.idle();
  await index.put(note("later"));
  await store.idle();
  assert.equal(rewrites.mock.callCount(), 1);
  assert.equal(attempts, 2);
  assert.deepEqual(await ids(index), ["a", "b", "beside", "later"]);
});

test("a removal writes no file while the upkeep deletes those without a version", {
  timeout,
}, async (t) => {
  const { index, store, own, rewrite } = await removing(t);
  const [pruning, asked] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  let deleting = false;
  let beside = false;
  const table = (await store["table"](store["layout"].rowsName, "read"))!;
  const optimize = table.optimize.bind(table);
  const prune = t.mock.method(table, "optimize", async (o: Parameters<typeof optimize>[0]) => {
    prune.mock.restore();
    assert.ok(o?.deleteUnverified);
    deleting = true;
    pruning.resolve();
    await asked.promise;
    const done = await optimize(o);
    deleting = false;
    return done;
  });
  Object.assign(own, { untidy: true, short: true });
  store.upkeepSoon();
  await pruning.promise;
  // The removal either waits for the upkeep, or is at its files already.
  const idle = store.idle.bind(store);
  t.mock.method(store, "idle", () => {
    asked.resolve();
    return idle();
  });
  t.mock.method(own, "rewrite", async (...args: Parameters<typeof rewrite>) => {
    beside ||= deleting;
    asked.resolve();
    await rewrite(...args);
  });
  await store.erase({ removed: true });
  assert.ok(!beside);
  assert.deepEqual(await ids(index), ["a", "b"]);
});

test("an upkeep that comes while a removal is at work leaves the lock to it", {
  timeout,
}, async (t) => {
  const { dir, index, store, own, rewrite } = await removing(t);
  t.mock.method(own, "rewrite", async (...args: Parameters<typeof rewrite>) => {
    await store["tend"](true);
    assert.equal(tryLock(dir, "upkeep"), undefined, "the removal has it");
    await rewrite(...args);
  });
  await store.erase({ removed: true });
  const free = tryLock(dir, "upkeep");
  assert.ok(free, "nobody has it");
  free.release();
  assert.deepEqual(await ids(index), ["a", "b"]);
});

test("a save needs room for the indexes in use, not for the replaced ones", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  let free = 1 << 30;
  const { index, store } = await program(t, dir, { freeBytes: async () => free });
  await index.put(note("a"));
  await store.optimize();
  const { rowsName } = store["layout"];
  // As a replaced index that waits to go.
  const old = join(dir, `${rowsName}.lance`, "_indices", "replaced");
  await mkdir(old);
  await writeFile(join(old, "page_data.lance"), Buffer.alloc(16 << 20));
  free = 12 << 20;
  assert.deepEqual((await index.put(note("b"))).writtenIds, ["b"]);
  // Too little to write the table again: the upkeep merges no files.
  const fragments = async () => (await (await documents(dir)).stats()).fragmentStats.numFragments;
  const before = await fragments();
  assert.ok(before > 1);
  free = 4 << 20;
  await store.optimize();
  assert.equal(await fragments(), before);
  await assert.rejects(index.put(note("c")), { code: "disk_full" });
  // A refused save has the upkeep delete what was replaced.
  assert.ok(store["short"]);
  free = 1 << 30;
  await store.optimize();
  assert.equal(await fragments(), 1);
});

/** An embedder that stops at one text until it is let go. */
class Gated extends ScriptedEmbedder {
  private readonly gated: string;
  constructor(gated = "older") {
    super();
    this.gated = gated;
  }
  readonly reached = Promise.withResolvers<void>();
  readonly open = Promise.withResolvers<void>();
  override async embedTexts(texts: string[]) {
    if (texts.some((text) => text.includes(this.gated))) {
      this.reached.resolve();
      await this.open.promise;
    }
    return super.embedTexts(texts);
  }
}

for (const newer of ["save", "removal"])
  test(`an older save does not undo a ${newer} confirmed while its step ran`, {
    timeout,
  }, async (t) => {
    const dir = await folder(t);
    const embedder = new Gated();
    const slow = await program(t, dir, { embedder });
    const { index, ledger } = await program(t, dir);
    await index.put(note("a", "the first text"));
    // The older save has more parts than the newer one, and its step holds the lock.
    const long = Array.from({ length: 40 }, (_, i) => `older paragraph ${i} `.repeat(40)).join(
      "\n\n",
    );
    const older = slow.index.put(note("a", long));
    await embedder.reached.promise;
    const later = newer === "save" ? index.put(note("a", "the newer text")) : index.remove("a");
    await until(async () => ledger.waiting().length === 1);
    embedder.open.resolve();
    await Promise.all([older, later]);
    const held = await index.get({ id: "a", text: {} });
    if (newer === "removal") assert.equal(held, null);
    else {
      assert.match(JSON.stringify(held), /the newer text/);
      assert.doesNotMatch(JSON.stringify(held), /older paragraph/);
    }
    // No part of the older save is left: the document has the rows of the newer text alone.
    await index.put(note("same", "the newer text"));
    const table = await documents(dir);
    const rows = (id: string) => table.countRows(`path = '${id}'`);
    assert.equal(await rows("a"), newer === "save" ? await rows("same") : 0);
  });

test("what a killed program had begun is finished beside later writes, and never over a newer one", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const killed = saver(t, dir, "group", "before");
  assert.deepEqual(await killed.ended, KILLED);
  // The next program prepares the three saves that got no answer, and answers others meanwhile.
  const embedder = new Gated("g0 is a note");
  const { index, ledger } = await program(t, dir, { embedder });
  await index.jobs();
  await embedder.reached.promise;
  assert.deepEqual((await index.put(note("other"))).writtenIds, ["other"]);
  assert.deepEqual(await ids(index), ["kept", "other"]);
  await index.put(note("g1", "the newer text"));
  await index.remove("g2");
  embedder.open.resolve();
  await until(async () => ledger.waiting().length === 0);
  assert.deepEqual(await ids(index), ["g0", "g1", "kept", "other"]);
  assert.match(JSON.stringify(await index.get({ id: "g1", text: {} })), /the newer text/);
});

const listing = (word: string, reversed = false) => {
  const documents = Array.from({ length: 65 }, (_, i) => {
    const text = `${word} text of note ${i}`;
    const sha256 = sha256Hex(text);
    return {
      id: `d${i}`,
      uri: `doc:d${i}`,
      version: word,
      content: { sha256, views: [{ kind: "text" as const, view: "main", sha256, text }] },
    };
  });
  return { documents: reversed ? documents.reverse() : documents };
};

test("a refresh that began before a save or a removal does not undo it", { timeout }, async (t) => {
  const dir = await folder(t);
  const first = await program(t, dir);
  const second = await program(t, dir);
  const texts = async () => {
    const found = new Set<string>();
    for (const { id } of (await first.index.list({ limit: 1000 })).documents) {
      const held = await first.index.get({ id, text: {} });
      found.add(/(\w+) text of note/.exec(JSON.stringify(held))![1]!);
    }
    return [...found];
  };
  // The first refresh takes its number, then reads. Between two of its batches the second, which
  // began later, saves the last document the first one still has to write.
  let began = first.ledger.last();
  const early = first.index.sync(listing("early"));
  await until(async () => first.ledger.last() > began);
  await second.index.sync(listing("late", true));
  await early;
  assert.deepEqual(await texts(), ["late"]);
  assert.equal((await ids(first.index)).length, 65);

  // A removal between two batches of a refresh, of a document the refresh still has to write:
  // the refresh cannot tell what the removal took, so it begins again as a newer one.
  await second.index.remove({ all: true });
  await first.index.sync({ documents: [listing("one").documents[64]!] });
  began = first.ledger.last();
  const again = first.index.sync(listing("again"));
  await until(async () => first.ledger.last() > began);
  // It takes what is there then: the first batch, and the document from before.
  assert.equal((await second.index.sync({ documents: [] })).removed, 65);
  await again;
  assert.deepEqual(await texts(), ["again"]);
  assert.equal((await ids(first.index)).length, 65);
  const written = (await first.store.storedSeqs("default", ["d64"])).get("d64")!;
  assert.ok(written > first.ledger.lastRemoval());
});

test("an older save that waits does not bring back what a refresh removed", {
  timeout,
}, async (t) => {
  const dir = await folder(t);
  const first = await program(t, dir);
  const [a, b] = listing("old").documents;
  await first.index.sync({ documents: [a!, b!] });
  // A job that no program works on yet has a new text for both.
  const jobs = await first.index.jobs();
  await jobs.stop();
  const [newA, newB] = listing("new").documents;
  const queued = (await jobs.sync({ documents: [newA!, newB!] })) as { job: string };
  // A refresh in which the second document is gone, made by another program.
  const second = await program(t, dir);
  assert.equal((await second.index.sync({ documents: [a!] })).removed, 1);
  assert.deepEqual(await ids(second.index), ["d0"]);
  const done = await (await second.index.jobs()).wait(queued.job);
  assert.deepEqual([done.committed, done.superseded], [1, 1]);
  assert.deepEqual(await ids(second.index), ["d0"]);
});

test("a full disk refuses saves, and searches and removals go on", { timeout }, async (t) => {
  const dir = await folder(t);
  let free = 1 << 30;
  const { index, store } = await program(t, dir, { freeBytes: async () => free });
  await index.put([note("a"), note("b")]);
  assert.equal((await index.status()).disk, undefined);

  free = 4096;
  assert.deepEqual((await index.status()).disk, { freeBytes: 4096, low: true });
  await assert.rejects(index.put(note("c")), { code: "disk_full" });
  const jobs = await index.jobs();
  await assert.rejects(jobs.submit({ documents: [note("d")] }), { code: "disk_full" });
  assert.equal((await index.find({ words: "lantern" })).hits.length, 2);
  assert.equal((await index.remove("a")).removed, 1);
  assert.deepEqual(await ids(index), ["b"]);
  // So does a sync that only removes, with its record of what the collection is built from.
  free = 1 << 30;
  const text = "a lantern from a source";
  const sha256 = sha256Hex(text);
  const views = [{ kind: "text" as const, view: "main", sha256, text }];
  const sent = { id: "s", uri: "doc:s", version: "1", content: { sha256, views } };
  const { job } = (await jobs.sync({ documents: [sent], head: "1" })) as { job: string };
  await jobs.wait(job);
  assert.deepEqual(await ids(index), ["b", "s"]);
  free = 4096;
  const emptied = (await jobs.sync({ documents: [], head: "2" })) as { job: string };
  await until(async () => (await jobs.status(emptied.job)).outcome === "committed");
  assert.deepEqual(await ids(index), ["b"]);
  // What was refused is not done later, and the folder opens as before.
  await index.close();
  const again = await program(t, dir, { freeBytes: async () => free });
  assert.equal((await again.ledger.waiting()).length, 0);
  free = 1 << 30;
  assert.deepEqual((await again.index.put(note("c"))).writtenIds, ["c"]);
  assert.deepEqual(await ids(again.index), ["b", "c"]);
  void store;
});

// Linux names a folder's file system, Windows a share in its path. macOS names neither.
test("an index folder on a network drive is refused", {
  skip: process.platform === "darwin",
}, async () => {
  const share = process.platform === "win32" ? "\\\\server\\share\\index" : "/mnt/share/index";
  await assert.rejects(
    refuseNetworkDrive(share, async () => 0x6969),
    { code: "store_settings_invalid" },
  );
  await refuseNetworkDrive("/var/index", async () => 0xef53);
});
