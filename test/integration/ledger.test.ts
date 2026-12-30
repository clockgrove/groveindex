import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { COPIED, Ledger, type Work } from "../../src/ledger.ts";
import { lock, ownFolder, shareFolder, tryLock } from "../../src/ledger-lock.ts";
import type { Removal } from "../../src/removal.ts";
import { cleanupLast } from "../helpers/fixture.ts";

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gi-ledger-"));
  const opened: Ledger[] = [];
  t.after(() => {
    for (const ledger of opened) ledger.close();
  });
  cleanupLast(t, dir);
  const open = () => opened[opened.push(new Ledger(dir)) - 1]!;
  return { dir, open };
}

const put = (id: string): Work => ({ id, kind: "put", fields: { title: id } });
const seqs = (ledger: Ledger) => ledger.take(64).map(({ seq }) => seq);
const dump = (db: DatabaseSync) =>
  JSON.stringify(Object.keys(COPIED).map((name) => db.prepare(`SELECT * FROM ${name}`).all()));

test("published words count on rollback and still owe vectors after reopening", (t) => {
  const { dir, open } = folder(t);
  const ledger = open();
  const { seqs } = ledger.queue({ job: "j", collection: "c", documents: [put("a"), put("b")] });
  ledger.wordsOnly(seqs, new Map());
  ledger.made(seqs);
  ledger.done([seqs[0]!]);
  // The previous release groups jobs by the physical state alone.
  const db = new DatabaseSync(join(dir, "ledger.db"), { readOnly: true });
  try {
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM documents WHERE job = 'j' AND state = 'done'").get()?.n,
      2,
    );
  } finally {
    db.close();
  }
  const again = open();
  assert.partialDeepStrictEqual(again.job("j"), { done: 1, waiting: 1, wordsOnly: 1 });
  assert.deepEqual(
    again.owed(2, { collection: "c", skip: [] }).map((r) => r.id),
    ["b"],
  );
  again.done(seqs);
  assert.partialDeepStrictEqual(again.job("j"), { done: 2, waiting: 0, wordsOnly: 0 });
});

test("a damaged ledger is refused, with what to do, and stays as it is", (t) => {
  const { dir, open } = folder(t);
  const path = join(dir, "ledger.db");
  writeFileSync(path, "junk".repeat(2_000));
  assert.throws(open, { code: "store_corrupt", hint: /new, empty folder/ });
  assert.equal(readFileSync(path, "utf8"), "junk".repeat(2_000));
});

test("a folder is replaced only while no program has its ledger open, and opened only after it", async (t) => {
  const { dir, open } = folder(t);
  const inUse = { code: "store_locked", message: /Another program has the index folder/ };
  const [one, two] = [new Ledger(dir), new Ledger(dir)];
  two.close();
  await assert.rejects(ownFolder(dir), inUse);
  // One that is about to end is waited for.
  const owning = ownFolder(dir);
  await sleep(100);
  one.close();
  const held = await owning;
  assert.throws(() => shareFolder(dir, 0), { code: "store_locked", message: /being replaced/ });
  new Ledger(dir, { owned: true }).close();
  held.release();

  // A killed program frees it, and so does one of the version before, which shares no lock.
  const path = join(dir, "ledger.db");
  const program = `import { DatabaseSync } from "node:sqlite";
    const { Ledger } = await import(${JSON.stringify(import.meta.resolve("../../src/ledger.ts"))});
    globalThis.held = process.argv[1] === "old"
      ? new DatabaseSync(${JSON.stringify(path)})
      : new Ledger(${JSON.stringify(dir)});
    if (process.argv[1] === "old") held.exec("BEGIN; SELECT * FROM counter");
    console.log("open");
    setInterval(() => {}, 1_000);`;
  for (const version of ["new", "old"]) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, version]);
    t.after(() => child.kill("SIGKILL"));
    await once(child.stdout, "data");
    await assert.rejects(ownFolder(dir), inUse);
    child.kill("SIGKILL");
    await once(child, "exit");
    (await ownFolder(dir)).release();
  }
  open();
});

test("work for one id is taken in order, and a removal cancels its waiting saves", (t) => {
  const { dir, open } = folder(t);
  const ledger = open();
  const queue = (job: string, documents: Work[]) =>
    ledger.queue({ job, collection: "c", documents, file: job });
  assert.deepEqual(queue("one", [put("a"), put("b")]), { seqs: [1, 2], files: [], known: false });
  assert.deepEqual(queue("two", [{ id: "a", kind: "patch" }])?.seqs, [3]);
  // A patch does not wait for the save before it: the save waits for the patch, and has its fields.
  assert.deepEqual(seqs(ledger), [2, 3]);
  assert.equal(ledger.amend(1, { size: 1 }, 3), true);
  assert.deepEqual(ledger.waiting("c")[0]?.details, { patched: { size: 1 }, patchedBy: 3 });
  assert.deepEqual(ledger.done([1]), { seqs: [1], files: [] });
  assert.equal(ledger.amend(1, { size: 2 }, 3), false);
  assert.deepEqual(seqs(ledger), [2, 3]);

  // A removal replaces the waiting patch of its id, and the patch's queue file is free.
  assert.partialDeepStrictEqual(queue("three", [{ id: "a", kind: "remove" }]), {
    seqs: [4],
    files: ["two"],
  });
  assert.deepEqual(seqs(ledger), [2, 4]);
  assert.deepEqual(
    [...ledger.states([1, 3, 4, 9])],
    [
      [1, "done"],
      [3, "replaced"],
      [4, "waiting"],
    ],
  );
  assert.equal(ledger.job("two")?.replaced, 1);
  // Work replaced during its step stays replaced.
  assert.deepEqual(ledger.done([3]).seqs, []);
  assert.deepEqual(ledger.waiting("c").find(({ seq }) => seq === 2)?.fields, { title: "b" });

  // Sent again, a request changes nothing and answers its numbers.
  assert.deepEqual(queue("three", [put("z")]), { seqs: [4], files: [], known: true });
  assert.equal(ledger.last(), 4);
  assert.throws(() => ledger.queue({ job: "three", collection: "other", documents: [put("z")] }), {
    code: "conflict",
  });

  // Without its row, as in a copy that lacks it, the counter goes on from the highest number in use.
  const db = new DatabaseSync(join(dir, "ledger.db"));
  t.after(() => db.close());
  db.exec("DELETE FROM counter");
  // A save does not replace a waiting removal of its id: it follows it.
  assert.deepEqual(queue("four", [put("a")]).seqs, [5]);
  assert.deepEqual(seqs(ledger), [2, 4]);
  // And it goes on after the rows are gone, and from the highest number the index holds.
  ledger.done([2, 4]);
  ledger.done([5]);
  ledger.forget(Date.now() + 1);
  assert.equal(ledger.job("one"), undefined);
  assert.deepEqual(queue("five", [put("a")]).seqs, [6]);
  ledger.atLeast(40);
  ledger.atLeast(9);
  assert.deepEqual(queue("six", [put("a")]).seqs, [41]);
});

test("a job is counted, paused and cancelled", (t) => {
  const ledger = folder(t).open();
  ledger.queue({ job: "j", collection: "c", documents: ["a", "b", "c", "d"].map(put), file: "f" });
  ledger.queue({ job: "k", collection: "c", documents: [put("e")] });
  ledger.done([1]);
  assert.deepEqual(ledger.fail(2, { code: "decode_failed" }, true).seqs, []);
  ledger.fail(2, { code: "decode_failed", details: { reason: "ffmpeg_missing" } });
  const counts = { total: 4, waiting: 2, done: 1, failed: 1, cancelled: 0, replaced: 0 };
  assert.partialDeepStrictEqual(ledger.job("j"), {
    ...counts,
    errors: [{ id: "b", error: { code: "decode_failed", details: { reason: "ffmpeg_missing" } } }],
  });

  ledger.control("j", "pause");
  assert.equal(ledger.job("j")?.control, "paused");
  assert.deepEqual(seqs(ledger), [5]);
  ledger.control("j", "resume");
  assert.deepEqual(seqs(ledger), [3, 4, 5]);

  assert.deepEqual(ledger.files(), ["f"]);
  // The queue file is free once no waiting document names it.
  assert.deepEqual(ledger.control("j", "cancel"), { seqs: [3, 4], files: ["f"] });
  assert.partialDeepStrictEqual(ledger.job("j"), {
    ...counts,
    waiting: 0,
    cancelled: 2,
    control: "cancelled",
  });
  ledger.control("j", "resume");
  assert.equal(ledger.job("j")?.control, "cancelled");
});

test("a copy is a base and the outbox's changes, of keyed tables only", (t) => {
  const { dir, open } = folder(t);
  const ledger = open();
  const other = open();
  const source = new DatabaseSync(join(dir, "ledger.db"));
  t.after(() => source.close());
  for (const name of Object.keys(COPIED))
    assert.ok(
      source
        .prepare(`PRAGMA table_info(${name})`)
        .all()
        .some(({ pk }) => pk),
      name,
    );
  // Without a copy the outbox stays empty.
  other.queue({ job: "one", collection: "c", documents: [put("a")] });
  assert.equal(ledger.outbox().length, 0);

  // From the first mark on, a program that already had the folder open fills the outbox too.
  ledger.mark("sending", "m1");
  other.queue({ job: "two", collection: "c", documents: [put("a"), put("b")] });
  const through = ledger.base(join(dir, "base.db"));
  other.done([2]);
  other.recordVendorJobs("e@1", [{ sha256: "ab", view: "#video", job: "v1" }]);
  assert.throws(() =>
    other.write(() => {
      other.cancel([3]);
      throw new Error("stop");
    }),
  );
  assert.deepEqual(
    ledger.outbox().map(({ n }) => n),
    [1, 2, 3],
  );
  assert.equal(through, 1);

  const base = new DatabaseSync(join(dir, "base.db"));
  t.after(() => base.close());
  const tables = base.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
  assert.deepEqual(tables.map(({ name }) => name).sort(), Object.keys(COPIED).sort());
  assert.equal(base.prepare("PRAGMA freelist_count").get()?.freelist_count, 0);
  for (const { n, changes } of ledger.outbox())
    if (n > through) assert.ok(base.applyChangeset(changes));
  assert.equal(dump(base), dump(source));

  // A removal done here waits for the publish that carries it.
  other.queue({ job: "three", collection: "c", documents: [{ id: "b", kind: "remove" }] });
  other.done([4]);
  assert.deepEqual(ledger.unpublishedRemovals(), [{ seq: 4, n: 5 }]);
  assert.deepEqual(
    ["two", "three"].map((job) => ledger.unpublishedOf(job)),
    [1, 1],
  );
  ledger.published(5);
  assert.deepEqual(ledger.unpublishedRemovals(), []);
  assert.equal(other.outbox().length, 0);
  ledger.mark("landed", "m1");
  ledger.mark("sending", undefined);
  assert.deepEqual(other.marks(), { landed: "m1" });
  ledger.toDelete(["x", "y"]);
  ledger.deleted(["x"]);
  assert.deepEqual(other.deletes(), ["y"]);
});

test("a removed id leaves the ledger's files", (t) => {
  const { dir, open } = folder(t);
  const ledger = open();
  const db = new DatabaseSync(join(dir, "ledger.db"));
  t.after(() => db.close());
  const id = "canary-7f3a9c51e2";
  ledger.queue({
    job: "one",
    collection: "c",
    documents: [{ ...put(id), fields: { owner: id } }],
    details: { needed: [id], sizes: { [id]: 1 } },
  });
  ledger.queue({ job: "two", collection: "c", documents: [{ id, kind: "remove" }] });
  ledger.done([2]);
  ledger.erase("c", [id]);
  assert.deepEqual(ledger.job("one")?.details, { needed: [""], sizes: {} });
  // A program in the middle of a read holds the checkpoint up, and it says so at once.
  db.exec("BEGIN; SELECT count(*) FROM documents");
  assert.equal(ledger.checkpoint(), false);
  db.exec("COMMIT");
  assert.equal(ledger.checkpoint(), true);
  for (const file of ["ledger.db", "ledger.db-wal"])
    assert.ok(!readFileSync(join(dir, file)).includes(id), file);
  // @ts-expect-error A transaction's work may not be asynchronous.
  ledger.write(async () => undefined);
});

test("a lock is waited for on a timer, kept by a paused holder and freed by a killed one", async (t) => {
  const { dir, open } = folder(t);
  const holder = spawn(process.execPath, [
    join(import.meta.dirname, "../helpers/hold-lock.ts"),
    dir,
    "step",
  ]);
  t.after(() => holder.kill("SIGKILL"));
  await once(holder.stdout, "data");
  assert.equal(tryLock(dir, "step"), undefined);
  // The other locks are their own.
  tryLock(dir, "upkeep")!.release();

  const ledger = open();
  const own = ledger.queue({ job: "one", collection: "c", documents: [put("a")] }).seqs;
  let ticks = 0;
  const ticker = setInterval(() => ticks++, 5);
  await assert.rejects(lock(dir, "step", { timeoutMs: 300 }), { code: "store_locked" });
  clearInterval(ticker);
  assert.ok(ticks >= 20, `${ticks} ticks while waiting`);
  // The program that gave up takes its own waiting work back.
  assert.deepEqual(ledger.cancel(own).seqs, own);

  // Windows cannot pause a process.
  if (process.platform !== "win32") {
    holder.kill("SIGSTOP");
    await assert.rejects(lock(dir, "step", { timeoutMs: 300 }), { code: "store_locked" });
  }
  const waiting = lock(dir, "step");
  holder.kill("SIGKILL");
  const [, start] = [await once(holder, "exit"), performance.now()];
  const held = await waiting;
  assert.ok(performance.now() - start < 1000);
  held.release();
  held.release();
  tryLock(dir, "step")!.release();
});

test("a waiting program is next, and a wait can be called off", async (t) => {
  const { dir } = folder(t);
  const first = tryLock(dir, "step")!;
  const stop = new AbortController();
  const stopped = assert.rejects(lock(dir, "step", { signal: stop.signal }), {
    name: "AbortError",
  });
  stop.abort();
  await stopped;

  const waiter = lock(dir, "step").then((held) => ({ held, who: "waiter" }));
  await sleep(50);
  first.release();
  // The program that just held the lock asks again at once, and still comes second.
  const again = lock(dir, "step").then((held) => ({ held, who: "again" }));
  const next = await Promise.race([waiter, again]);
  assert.equal(next.who, "waiter");
  next.held.release();
  (await again).held.release();
});

test("a queue file that is written again keeps those of its own parts that are still named, and gets no other", (t) => {
  const ledger = folder(t).open();
  const parts = ["queue/kept", "queue/gone"];
  ledger.queue({ job: "j", collection: "c", documents: [put("a")], file: "queue/one", parts });
  assert.deepEqual(ledger.refile("queue/one", "queue/two", ["queue/kept", "queue/other"]), {
    named: true,
    gone: ["queue/gone"],
  });
  assert.deepEqual(ledger.files(), ["queue/kept", "queue/two"]);
});

test("the oldest erasure is found without reading the others", (t) => {
  const { open } = folder(t);
  const ledger = open();
  const [day, now] = [24 * 60 * 60_000, Date.now()];
  const record = (id: string, o: Partial<Removal>) =>
    ledger.erasure(id, {
      id,
      at: now,
      rewrittenAt: 0,
      vectors: [id],
      media: [],
      unused: false,
      ...o,
    });
  ledger.write(() => {
    for (let n = 0; n < 500; n++) {
      record(`removed-${n}`, { at: now - n });
      record(`saved-again-${n}`, { at: now - day - n, replaced: true });
    }
    // Its files were written again since, so it is not the next one.
    record("rewritten", { at: now - 2 * day, rewrittenAt: now });
    record("rebuilt", { at: now - 3 * day, unused: true, rebuilding: "notes" });
  });
  const plan = ledger["all"].bind(ledger);
  const asked: { sql: string; values: SQLInputValue[]; rows: number }[] = [];
  for (const name of ["all", "get"] as const) {
    const run = ledger[name].bind(ledger);
    t.mock.method(ledger, name as never, (sql: string, ...values: SQLInputValue[]) => {
      const found = run(sql, ...values);
      asked.push({ sql, values, rows: [found].flat().length });
      return found;
    });
  }
  assert.deepEqual(ledger.nextErasures(), [
    { at: now - 499, rewrittenAt: 0 },
    { at: now - day - 499, rewrittenAt: 0, replaced: true },
    { at: now - 3 * day, rewrittenAt: 0, rebuilding: "notes" },
  ]);
  assert.equal(ledger.oldestRemoval(), now - 3 * day);
  t.mock.restoreAll();
  assert.equal(
    asked.reduce((sum, { rows }) => sum + rows, 0),
    4,
  );
  // An index gives each its first row: nothing is read to be sorted or left out.
  const plans = asked.flatMap(({ sql, values }) => plan(`EXPLAIN QUERY PLAN ${sql}`, ...values));
  for (const { detail } of plans) assert.match(String(detail), /USING INDEX erasures_/);
  for (const id of ["rebuilt", "rewritten"]) ledger.erasure(id);
  assert.equal(ledger.oldestRemoval(), now - 499);
});

test("a publish learns which erasures were written since its cut, and when one went a step on", (t) => {
  const { open } = folder(t);
  const ledger = open();
  const removal = (id: string): Removal => ({
    id,
    at: 1,
    rewrittenAt: 0,
    vectors: [],
    media: [],
    unused: false,
  });
  const since = (n: number) => ledger.erasuresSince(n)?.map(({ id }) => id);
  // A folder without a copy keeps no list.
  ledger.erasure("early", removal("early"));
  assert.equal(ledger.lastErasing(), 0);

  ledger.mark("base", "b1");
  ledger.erasure("one", removal("one"));
  const cut = ledger.lastErasing();
  assert.deepEqual(since(cut), []);
  ledger.erasure("two", removal("two"));
  ledger.erasure("one", { ...removal("one"), vectors: ["v"] });
  assert.deepEqual(since(cut), ["two", "one"]);
  ledger.erasure("two", { ...removal("two"), rewrittenAt: 2 });
  assert.equal(since(cut), undefined);
  const next = ledger.lastErasing();
  assert.deepEqual(since(next), []);
  ledger.erasure("two");
  assert.equal(since(next), undefined);
  const last = ledger.lastErasing();
  ledger.dropErasing(last);
  // The numbers go on after the list was emptied.
  ledger.erasure("three", removal("three"));
  assert.ok(ledger.lastErasing() > last);
  assert.deepEqual(since(last), ["three"]);
});

test("a commit and a look at the backlog read no job of the month that has ended", (t) => {
  const { open, dir } = folder(t);
  const ledger = open();
  ledger.queue({ job: "old", collection: "c", documents: [put("a"), put("b")] });
  ledger.done([1]);
  ledger.fail(2, { code: "decode_failed" });
  assert.deepEqual(ledger.backlog(), { waiting: 0, failed: 1 });
  const before = Date.now();
  ledger.queue({ job: "new", collection: "c", documents: [put("c"), put("d")] });
  const { oldest, ...counts } = ledger.backlog();
  assert.deepEqual(counts, { waiting: 2, failed: 1 });
  assert.ok(oldest! >= before);

  // What SQLite says that it reads for each statement: rows by an index, and no whole table.
  const db = new DatabaseSync(join(dir, "ledger.db"));
  t.after(() => db.close());
  const plans: string[] = [];
  const prepare = DatabaseSync.prototype.prepare;
  t.mock.method(DatabaseSync.prototype, "prepare", function (this: DatabaseSync, sql: string) {
    if (/^\s*(SELECT|DELETE)/.test(sql))
      for (const { detail } of prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`).all())
        plans.push(String(detail));
    return prepare.call(this, sql);
  });
  ledger.backlog();
  ledger.reindexing();
  ledger.forget(Date.now() + 1);
  assert.ok(plans.length > 5);
  const waits =
    /^SCAN \w+ USING (COVERING )?INDEX (documents_(waiting|order|file|failed)|jobs_reindex)\b/;
  assert.deepEqual(
    plans.filter((plan) => /^SCAN (documents|jobs|d)\b/.test(plan) && !waits.test(plan)),
    [],
  );
  assert.equal(ledger.job("old"), undefined);
  assert.equal(ledger.job("new")?.waiting, 2);
});
