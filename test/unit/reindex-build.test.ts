import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore } from "../../src/lance-store.ts";
import type { LocalIndex } from "../../src/local.ts";
import { unfilled } from "../../src/reindex.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { Tenant } from "../../src/tenant.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const picture = {
  id: "lantern",
  bytes: Buffer.from("a lantern by the lake").toString("base64"),
  mediaType: "image/png",
};

const embedder = (id: string, more = {}) =>
  Object.assign(new ScriptedEmbedder(8), { id }, more) as ScriptedEmbedder;

/** A server on a folder of its own, that changes from `old` to `next`. */
async function changing(t: TestContext, old = embedder("old"), next = embedder("next")) {
  const dir = await tempDir("reindex-build");
  cleanupLast(t, dir);
  const open = async (...[first, other]: ScriptedEmbedder[]) => {
    s.tenant = await Tenant.open({
      store: { dir },
      models: join(dir, "models"),
      embedder: first!,
      ...(other && { nextEmbedder: other }),
      fields: { title: "string" },
    });
    s.tenant.begin();
  };
  const s = {
    tenant: undefined as unknown as Tenant,
    open,
    index: () => s.tenant.served(s.tenant.indexes.get("default")!),
    store: () => (s.tenant.indexes.get("default") as LocalIndex).lanceStore!,
    async reaches(state: string) {
      for (;;) {
        const status = await s.tenant.reindex();
        if (status.state === state) return status;
        await sleep(20);
      }
    },
  };
  await open(old, next);
  t.after(() => s.tenant.close());
  return s;
}

const notes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `note-${i}`, markdown: `Note ${i} about herons.` }));

test("a text is paid for once, though its document changes in the build", async (t) => {
  const next = embedder("next");
  const s = await changing(t, undefined, next);
  const embed = next.embedTexts.bind(next);
  const paid: string[] = [];
  const ids = notes(3).map(({ id }) => id);
  next.embedTexts = async (texts) => {
    const asked = texts.filter((text) => text.includes("herons"));
    // The documents change after they were read and before their vectors are written.
    if (asked.length && !paid.length) await s.index().patch(ids, { title: "one" });
    paid.push(...asked);
    return embed(texts);
  };
  await s.index().put([...notes(3), picture]);
  await s.tenant.controlReindex("start");
  await s.reaches("missing");
  await s.index().patch(ids, { title: "two" });
  const { rowsName } = s.store().layoutOf([next]);
  while ((await s.store().differences(rowsName)).lacking.length) await sleep(20);
  assert.equal(paid.length, 3);
});

test("a plan reads documents by the page, and the state of a build comes without one", async (t) => {
  const s = await changing(t);
  await s.index().put([...notes(39), picture]);
  const read = t.mock.method(LanceStore.prototype, "rowsOf");
  const pages = [];
  for await (const page of unfilled(s.store(), [embedder("next")])) pages.push(page);
  assert.equal(read.mock.callCount(), 2);
  assert.deepEqual(
    pages.flat().map(({ of, wanted, missing }) => [of.path, wanted.length, missing]),
    pages
      .flat()
      .map(({ of }) => (of.path === "lantern" ? ["lantern", 1, "media"] : [of.path, 1, undefined])),
  );
  assert.equal((await s.tenant.reindex()).spaces[0]?.texts, 39);

  // Once the caller has gone, no further page is read.
  const gone = new AbortController();
  read.mock.resetCalls();
  const { rowsOf } = s.store();
  t.mock.method(s.store(), "rowsOf", (...args: Parameters<typeof rowsOf>) => {
    gone.abort();
    return LanceStore.prototype.rowsOf.apply(s.store(), args);
  });
  await assert.rejects(s.tenant.reindex({ signal: gone.signal }), { code: "deadline_exceeded" });
  await sleep(50);
  assert.equal(read.mock.callCount(), 1);

  await s.tenant.controlReindex("start");
  await s.reaches("missing");
  read.mock.resetCalls();
  const status = await s.tenant.reindex();
  assert.deepEqual([status.done, status.spaces, read.mock.callCount()], [40, [], 0]);
});

test("a server that names only the next embedder leaves the build as it is", async (t) => {
  const s = await changing(t);
  await s.index().put([...notes(1), picture]);
  const { job } = await s.tenant.controlReindex("start");
  await s.reaches("missing");
  await s.tenant.close();
  await s.open(embedder("next"));
  await s
    .index()
    .status()
    .catch(() => {});
  const { reindex } = s.store();
  reindex?.drive();
  while (reindex?.["running"]) await sleep(5);
  await s.tenant.close();
  await s.open(embedder("old"), embedder("next"));
  const { job: now } = await s.reaches("missing");
  assert.equal(now, job);
});

test("a cancel that comes as the job switches keeps the way back", async (t) => {
  const s = await changing(t);
  await s.index().put(notes(1));
  const reindex = s.store().reindex!;
  const turn = reindex["turn"].bind(reindex);
  t.mock.method(
    reindex,
    "turn" as never,
    (async () => {
      // The switch has let the step lock go, and the job does not say yet that it is over.
      await reindex.control("cancel");
      return turn();
    }) as never,
  );
  await s.tenant.controlReindex("start");
  await s.reaches("switched");
  assert.equal((await s.store().aside()).length, 1);
  await s.tenant.controlReindex("back");
  while ((await s.tenant.reindex()).from[0]!.id !== "old") await sleep(20);
});

test("a document's text is whole after a change from an embedder of passages", async (t) => {
  const passageModel = { window: 200, count: (input: string) => input.length };
  const s = await changing(t, embedder("old", { passageModel }));
  const markdown = `# Birds\n\n${Array.from({ length: 30 }, (_, i) => `Sentence ${i} is about herons.`).join(" ")}`;
  await s.index().put({ id: "birds", markdown });
  await s.tenant.controlReindex("start");
  await s.reaches("switched");
  const found = await s.index().get({ id: "birds", text: {} });
  assert.equal(found?.text?.content, markdown);
  // One row beside the passages has all of it, as in an index that was built so.
  const words = "Sentence 0 Sentence 29";
  const [hit] = (await s.index().find({ words, limit: 1 })).hits;
  assert.equal(hit?.id, "birds");
  const rows = await s.store().rowsOf("default", ["birds"], ["next"]);
  const [own] = rows.filter(({ text }) => text === markdown);
  assert.ok(own?.[s.store().columnOf("next")]);
});

test("an erasure compares the tables whole while saves go on", async (t) => {
  const s = await changing(t);
  await s.index().put([
    { id: "a", markdown: "The zebrafish secret." },
    { id: "b", markdown: "The walrus secret." },
  ]);
  await s.tenant.controlReindex("start");
  await s.reaches("switched");
  const store = s.store();
  const [old] = await store.aside();
  await s.index().remove(["a"]);
  const stamps = store["stamps"].bind(store);
  const whole: boolean[] = [];
  t.mock.method(
    store,
    "stamps" as never,
    (async (...args: Parameters<typeof stamps>) => {
      if (args[1]) return stamps(...args);
      whole.push(store["slot"] !== undefined);
      const found = await stamps(...args);
      // A document is replaced after it was compared.
      if (whole.length === 2) await s.index().put({ id: "b", markdown: "Something else." });
      return found;
    }) as never,
  );
  const local = s.tenant.indexes.get("default") as LocalIndex;
  assert.deepEqual(await local.finishRemoval({ now: true }), { complete: true });
  assert.deepEqual(whole, [false, false]);
  // Neither the removed document nor the replaced text is left in the table before.
  const files = await readdir(join(store.dir, `${old}.lance`), {
    recursive: true,
    withFileTypes: true,
  });
  for (const file of files.filter((entry) => entry.isFile())) {
    const bytes = await readFile(join(file.parentPath, file.name));
    assert.ok(!bytes.includes("secret"), file.name);
  }
});
