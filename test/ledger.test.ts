import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { COPIED, Ledger, type Work } from "../src/ledger.ts";
import { lock, tryLock } from "../src/ledger-lock.ts";

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "gi-ledger-"));
  const opened: Ledger[] = [];
  t.after(() => {
    for (const ledger of opened) ledger.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => opened[opened.push(new Ledger(dir)) - 1]!;
  return { dir, open };
}

const put = (id: string): Work => ({ id, kind: "put", fields: { title: id } });
const seqs = (ledger: Ledger) => ledger.take(64).map(({ seq }) => seq);
const dump = (db: DatabaseSync) =>
  JSON.stringify(Object.keys(COPIED).map((name) => db.prepare(`SELECT * FROM ${name}`).all()));

test("work for one id is taken in order, and a removal cancels its waiting saves", (t) => {
  const { dir, open } = folder(t);
  const ledger = open();
  const queue = (job: string, documents: Work[]) =>
    ledger.queue({ job, collection: "c", documents, file: job });
  assert.deepEqual(queue("one", [put("a"), put("b")]), { seqs: [1, 2], files: [] });
  assert.deepEqual(queue("two", [{ id: "a", kind: "patch" }])?.seqs, [3]);
  // The patch waits for the save before it; the other id does not.
  assert.deepEqual(seqs(ledger), [1, 2]);
  assert.deepEqual(ledger.done([1]), { seqs: [1], files: [] });
  assert.deepEqual(seqs(ledger), [2, 3]);

  // A removal replaces the waiting patch of its id, and the patch's queue file is free.
  assert.deepEqual(queue("three", [{ id: "a", kind: "remove" }]), { seqs: [4], files: ["two"] });
  assert.deepEqual(seqs(ledger), [2, 4]);
  assert.equal(ledger.job("two")?.replaced, 1);
  // Work replaced during its step stays replaced.
  assert.deepEqual(ledger.done([3]).seqs, []);
  assert.deepEqual(ledger.waiting("c").find(({ seq }) => seq === 2)?.fields, { title: "b" });

  // Sent again, a request changes nothing.
  assert.equal(queue("three", [{ id: "a", kind: "remove" }]), undefined);
  assert.equal(ledger.last(), 4);

  // Without its row, as in a copy that lacks it, the counter goes on from the highest number in use.
  const db = new DatabaseSync(join(dir, "ledger.db"));
  t.after(() => db.close());
  db.exec("DELETE FROM counter");
  assert.deepEqual(queue("four", [put("a")])?.seqs, [5]);
  // And it goes on after the rows are gone.
  ledger.done([2, 4, 5]);
  ledger.forget(Date.now() + 1);
  assert.equal(ledger.job("one"), undefined);
  assert.deepEqual(queue("five", [put("a")])?.seqs, [6]);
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

  ledger.published(3);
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
  ledger.queue({ job: "one", collection: "c", documents: [{ ...put(id), fields: { owner: id } }] });
  ledger.queue({ job: "two", collection: "c", documents: [{ id, kind: "remove" }] });
  ledger.done([2]);
  ledger.erase("c", [id]);
  ledger.checkpoint();
  for (const file of ["ledger.db", "ledger.db-wal"])
    assert.ok(!readFileSync(join(dir, file)).includes(id), file);
  // @ts-expect-error A transaction's work may not be asynchronous.
  ledger.write(async () => undefined);
});

test("a lock is waited for on a timer, kept by a paused holder and freed by a killed one", async (t) => {
  const { dir, open } = folder(t);
  const holder = spawn(process.execPath, [
    join(import.meta.dirname, "helpers/hold-lock.ts"),
    dir,
    "step",
  ]);
  t.after(() => holder.kill("SIGKILL"));
  await once(holder.stdout, "data");
  assert.equal(tryLock(dir, "step"), undefined);
  // The other locks are their own.
  tryLock(dir, "upkeep")!.release();

  const ledger = open();
  const own = ledger.queue({ job: "one", collection: "c", documents: [put("a")] })!.seqs;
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
  (await waiting).release();
  assert.ok(performance.now() - start < 1000);
  tryLock(dir, "step")!.release();
});
