import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { cp, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore, type TableLayout } from "../../src/lance-store.ts";
import { Ledger } from "../../src/ledger.ts";
import { LocalIndex } from "../../src/local.ts";
import { Remake, unfilled } from "../../src/reindex.ts";
import { settle } from "../../src/restore.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { Tenant } from "../../src/tenant.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const next = { id: "next", revision: "1", dimension: 4 };

/** Fills the table beside with what it lacks, each part with the same vector. */
async function fill(store: LanceStore, layout: TableLayout) {
  const { lacking } = await store.differences(layout.rowsName);
  const documents = await Promise.all(
    lacking.map(async (of) => ({
      of,
      records: (await store.rowsOf(of.tree, [of.path])).map((row) =>
        row._row === "part"
          ? { ...row, [layout.spaces[0]!.column]: Float32Array.of(1, 0, 0, 0) }
          : row,
      ),
    })),
  );
  const held = await store.hold();
  await store.putBeside(layout, documents);
  await held.release();
}

async function holds(dir: string, table: string, word: string) {
  const files = await readdir(join(dir, `${table}.lance`), {
    recursive: true,
    withFileTypes: true,
  });
  for (const file of files)
    if (file.isFile() && (await readFile(join(file.parentPath, file.name))).includes(word))
      return true;
  return false;
}

test("the tables of a reindex keep their documents, and a removal takes its own from both", async (t) => {
  const dir = await tempDir("reindex");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder(4);
  const before = await LocalIndex.open({ dir, embedder, fields: {} });
  t.after(() => before.close());
  await before.put(
    ["heron", "zebrafish", "walrus"].map((id) => ({
      id,
      uri: `x:${id}`,
      markdown: `a ${id} here`,
    })),
  );
  const store = before.lanceStore!;
  const layout = store.layoutOf([next]);
  await store.markBeside(layout);
  await fill(store, layout);
  await before.remove(["zebrafish"]);
  assert.deepEqual(await before.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(await store.differences(layout.rowsName), { total: 2, lacking: [], over: [] });
  assert.equal(await holds(dir, layout.rowsName, "zebrafish"), false);

  const held = await store.hold();
  await store.switchTo(layout, [next]);
  await held.release();
  const [old] = await store.aside();
  const after = await LocalIndex.open({
    dir,
    embedder: Object.assign(new ScriptedEmbedder(4), { id: "next" }) as never,
    fields: {},
  });
  t.after(() => after.close());
  assert.equal((await after.list()).documents.length, 2);
  await after.remove(["walrus"]);
  assert.deepEqual(await after.finishRemoval({ now: true }), { complete: true });
  const now = after.lanceStore!;
  assert.deepEqual(await now.differences(old!), { total: 1, lacking: [], over: [] });
  assert.equal(await holds(dir, old!, "walrus"), false);

  const last = await now.hold();
  await now.dropBeside();
  await last.release();
  assert.equal(existsSync(join(dir, `${old}.lance`)), false);
  assert.deepEqual(await after.finishRemoval({ now: true }), { complete: true });
});

test("held text is made again for the next embedder, and cut where it is too long for it", async (t) => {
  const dir = await tempDir("remake");
  cleanupLast(t, dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(4),
    fields: { title: "string" },
  });
  t.after(() => index.close());
  const long = Array.from({ length: 30 }, (_, i) => `Sentence ${i} is about herons.`).join(" ");
  await index.put([
    {
      id: "birds",
      uri: "x:birds",
      markdown: `# Birds\n\n## Herons\n\n${long}`,
      fields: { title: "Birds" },
    },
    { id: "fish", uri: "x:fish", markdown: "Some **bold** fish.", fields: { title: "Fish" } },
  ]);
  const seen: string[] = [];
  const space = Object.assign(new ScriptedEmbedder(4), {
    id: "next",
    passageModel: { window: 200, count: (input: string) => input.length },
  });
  const embed = space.embedTexts.bind(space);
  space.embedTexts = async (texts: string[]) => (seen.push(...texts), embed(texts));
  const store = index.lanceStore!;
  const asked: unknown[] = [];
  for await (const page of unfilled(store, [space]))
    asked.push(...page.flatMap(({ wanted }) => wanted.map(({ content }) => content)));
  const [held] = (await store.rowsOf("default", ["birds"])).filter((row) => row._row === "part");
  const rows = await (await Remake.of(store, "default", ["birds", "fish"], [space])).records(
    "default",
  );
  assert.deepEqual(seen.sort(), asked.sort());
  assert.ok(seen.includes("fish\nSome bold fish."));
  // The whole text beside the passages goes, as from a sync with such an embedder.
  assert.ok(seen.every((text) => /^(fish|Birds › Herons)\n/.test(text)));
  const cut = rows.filter((row) => row.path === "birds" && row._row === "part");
  assert.ok(cut.length > 3);
  assert.ok(seen.every((text) => text.length <= 200));
  for (const row of cut) assert.equal(row.viewAnchor, held!.viewAnchor);
  assert.equal(new Set(cut.map((row) => row.key)).size, cut.length);
  assert.ok(cut.every((row) => row[store.columnOf("next")]));
});

test("a server changes its embedders while it takes saves, and goes back", async (t) => {
  const dir = await tempDir("change");
  cleanupLast(t, dir);
  const embedder = (id: string) => Object.assign(new ScriptedEmbedder(8), { id }) as never;
  const open = () =>
    Tenant.open({
      store: { dir },
      models: join(dir, "models"),
      embedder: embedder("old"),
      nextEmbedder: embedder("next"),
    });
  let tenant = await open();
  t.after(() => tenant.close());
  tenant.begin();
  const index = () => tenant.served(tenant.indexes.get("default")!);
  const picture = (id: string) => ({
    id,
    bytes: Buffer.from(`${id} by the lake`).toString("base64"),
    mediaType: "image/png",
  });
  const reaches = async (state: string) => {
    for (;;) {
      const status = await tenant.reindex();
      if (status.state === state) return status;
      await sleep(20);
    }
  };
  const finds = async (text: string) => (await index().find({ words: text, limit: 1 })).hits[0]?.id;
  const recorded = async () => (await index().status()).recordedEmbedder?.id;

  await index().put([{ id: "note", markdown: "A note about herons." }, picture("lantern")]);
  await tenant.controlReindex("start");
  // The picture from before the build is nowhere to be read from.
  const waits = await reaches("missing");
  assert.deepEqual(waits.missing, { documents: 1, ids: ["lantern"] });
  // Asked while it is paused and a save is not in the new table yet, it still knows what is missing.
  const old = (tenant.indexes.get("default") as LocalIndex).lanceStore!;
  await tenant.job(waits.job!, undefined, "pause");
  while (old.reindex!["running"]) await sleep(5);
  await index().put({ id: "walk", markdown: "A walk along the shore." });
  old.reindex!["looked"]!.at = 0;
  const paused = await tenant.reindex();
  assert.deepEqual([paused.state, paused.missing], ["paused", waits.missing]);
  await tenant.job(waits.job!, undefined, "resume");
  while (old.reindex && old.reindex["filled"] !== (await old.written())) await sleep(5);
  const resumed = await tenant.reindex();
  assert.deepEqual([resumed.state, resumed.missing], ["missing", waits.missing]);
  await index().put(picture("bridge"));
  assert.equal(await recorded(), "old");
  await index().put(picture("lantern"));
  const now = await reaches("switched");
  assert.deepEqual([now.from[0]!.id, now.missing], ["next", undefined]);
  assert.equal(await recorded(), "next");
  for (const id of ["note", "lantern", "bridge"])
    assert.equal(await finds(id === "note" ? "herons" : `${id} by the lake`), id);

  // Its settings still name the old one first.
  await tenant.close();
  tenant = await open();
  tenant.begin();
  assert.equal(await recorded(), "next");
  await index().put({ id: "later", markdown: "A walrus came later." });
  await index().remove(["note"]);
  await assert.rejects(tenant.controlReindex("start"), { code: "conflict" });
  const { lanceStore } = tenant.indexes.get("default") as LocalIndex;
  const ledger = (await lanceStore!.ledger())!;
  const describe = ledger.describe.bind(ledger);
  let failed = false;
  t.mock.method(ledger, "describe", (...args: Parameters<typeof describe>) => {
    const { reindex } = args[1] as { reindex?: { open: boolean } };
    if (failed || !reindex || reindex.open) return describe(...args);
    failed = true;
    throw new Error("The disk is full.");
  });
  // What is held back depends on the last saves, not on the size of the index.
  const reads: { held: boolean; whole: boolean }[] = [];
  for (const name of ["differences", "withoutVector"] as const) {
    const read = LanceStore.prototype[name] as (...args: unknown[]) => unknown;
    t.mock.method(LanceStore.prototype, name, function (this: LanceStore, ...args: unknown[]) {
      const held = this.reindex?.["held"] !== undefined;
      reads.push({ held, whole: args[name === "differences" ? 1 : 2] === undefined });
      return read.apply(this, args);
    });
  }
  await tenant.controlReindex("back");
  // Every save that is answered while it changes is there after it.
  const saved: string[] = [];
  while ((await recorded()) !== "old") {
    const id = `during-${saved.length}`;
    await index().put({ id, markdown: `Saved as number ${saved.length}.` });
    saved.push(id);
  }
  await reaches("switched");
  // The note that it switched failed at first: the saves waited, and none was refused.
  assert.ok(failed);
  assert.ok(reads.some(({ held }) => held));
  assert.deepEqual(
    reads.filter(({ held, whole }) => held && whole),
    [],
  );
  assert.equal(await finds("walrus"), "later");
  const { documents } = await index().list({ limit: 1000 });
  assert.deepEqual(
    documents.map(({ id }) => id).sort(),
    ["bridge", "lantern", "later", "walk", ...saved].sort(),
  );
  assert.equal((await tenant.controlReindex("finish")).state, "none");

  // A build that is given up takes its table with it.
  await index().put(picture("pier"));
  const { job } = await tenant.controlReindex("start");
  await tenant.job(job!, undefined, "pause");
  assert.equal((await tenant.reindex()).state, "paused");
  await tenant.job(job!, undefined, "resume");
  await reaches("missing");
  assert.equal((await tenant.job(job!, undefined, "cancel"))?.outcome, "cancelled");
  assert.equal((await tenant.reindex()).state, "none");
  assert.equal((await readdir(dir)).filter((name) => name.startsWith("documents_")).length, 1);
  t.mock.method((tenant.indexes.get("default") as LocalIndex).lanceStore!, "disk", async () => ({
    freeBytes: 10,
    low: false,
  }));
  await assert.rejects(tenant.controlReindex("start"), { code: "disk_full" });
});

test("the ledger names what was written since, or says that it cannot", async (t) => {
  const dir = await tempDir("since");
  cleanupLast(t, dir);
  const ledger = new Ledger(dir);
  t.after(() => ledger.close());
  const queue = (...ids: string[]) =>
    ledger.queue({
      job: ids.join(),
      collection: "default",
      documents: ids.map((id) => ({ id, kind: "put" as const })),
    }).seqs;
  const [early] = queue("early", "waits");
  const { mark } = ledger.since();
  const [late] = queue("late", "later");
  ledger.done([late!, early!]);
  const next = ledger.since(mark);
  assert.deepEqual(next.written, new Map([["default", ["early", "late"]]]));
  assert.deepEqual(ledger.since(next.mark).written, new Map());
  // A write outside the queue, a table that was dropped, and a removed document's name.
  ledger.next();
  assert.equal(ledger.since(next.mark).written, undefined);
  const { mark: after } = ledger.since();
  ledger.dropping();
  assert.equal(ledger.since(after).written, undefined);
  ledger.erase("default", ["late"]);
  assert.equal(ledger.since(mark).written, undefined);
});

test("a state from the middle of a build goes on as that, without what was removed since", async (t) => {
  const root = await tempDir("reindex-restored");
  cleanupLast(t, root);
  const open = async (name: string, id?: string) => {
    const embedder = Object.assign(new ScriptedEmbedder(4), id && { id }) as never;
    const index = await LocalIndex.open({ dir: join(root, name), embedder, fields: {} });
    t.after(() => index.close());
    return { index, store: index.lanceStore! };
  };
  const first = await open("now");
  await first.index.put(["heron", "zebrafish"].map((id) => ({ id, markdown: `a ${id} here` })));
  const layout = first.store.layoutOf([next]);
  // The job that fills the table can be in a copy without the mark of the table.
  const job = { to: [next], table: layout.rowsName, open: true };
  (await first.store.ledger(true)).queue({
    job: "build",
    collection: "default",
    documents: [],
    details: { reindex: job },
  });
  await fill(first.store, layout);
  assert.deepEqual(await first.store.aside(), [layout.rowsName]);
  await first.index.close();
  await cp(join(root, "now"), join(root, "then"), { recursive: true });

  const now = await open("now");
  await now.index.remove(["zebrafish"]);
  const then = await open("then");
  const ledgers = { now: (await now.store.ledger())!, then: (await then.store.ledger())! };
  await settle(
    { store: now.store, ledger: ledgers.now },
    { store: then.store, ledger: ledgers.then },
    join(root, "lists.db"),
    false,
  );
  assert.deepEqual(await then.store.aside(), [layout.rowsName]);
  // Nothing is spent on a build that was asked for before the restore.
  assert.deepEqual(
    [ledgers.now, ledgers.then].map((ledger) => ledger.job("build")!.control),
    [undefined, "paused"],
  );
  assert.equal((await then.store.removal()).complete, false);
  assert.deepEqual(await then.index.finishRemoval({ now: true }), { complete: true });
  for (const table of [then.store.documentsTable, layout.rowsName])
    assert.equal(await holds(then.store.dir, table, "zebrafish"), false);
  const same = { total: 1, lacking: [], over: [] };
  assert.deepEqual(await then.store.differences(layout.rowsName), same);

  // The table is there from the first rows on, and counts from the switch on.
  const other = await open("then", "next");
  assert.deepEqual([await then.store.counts(), await other.store.counts()], [true, false]);
  const held = await then.store.hold();
  await then.store.switchTo(layout, [next]);
  await held.release();
  assert.deepEqual([await then.store.counts(), await other.store.counts()], [false, true]);
});
