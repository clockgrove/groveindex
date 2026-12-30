import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { LanceStore } from "../../src/lance-store.ts";
import { DROPPING } from "../../src/lance-store/layout.ts";
import { tryLock } from "../../src/ledger-lock.ts";
import { Ledger } from "../../src/ledger.ts";
import { type LocalIndex, openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a source search after an interrupted drop survives a save and reopen", async (t) => {
  const dir = await tempDir("drop-search");
  cleanupLast(t, dir);
  const source: Source = {
    async list() {
      return [{ id: "lamp", uri: "lamp", path: "lamp", version: "1", text: "lantern" }];
    },
    async load() {
      return { bytes: Buffer.from("lantern"), views: [] };
    },
  };
  const open = async (id: string) => {
    const embedder = Object.assign(new ScriptedEmbedder(16), { id });
    const index = await openIndex({ backend: "local", dir, fields: {}, embedder, source });
    t.after(() => index.close());
    return index;
  };
  const search = async (index: LocalIndex) => {
    const { hits } = await index.find({ words: "lantern", limit: 1 });
    assert.equal(hits[0]?.id, "lamp");
  };
  const first = await open("first");
  await search(first);
  await first.close();
  const second = await open("second");
  await second.sync({ documents: [], rebuild: true });
  await search(second);
  await second.close();

  // Interrupt the reset after the files are gone but before the ledger clears the drop.
  const back = await open("first");
  const fact = Ledger.prototype.fact;
  const crash = t.mock.method(
    Ledger.prototype,
    "fact",
    function (this: Ledger, key: string, holds?: boolean) {
      if (key.startsWith(DROPPING) && holds === false) throw new Error("interrupted drop");
      return fact.call(this, key, holds);
    },
  );
  await assert.rejects(back.sync({ documents: [], rebuild: true }), /interrupted drop/);
  crash.mock.restore();
  await back.close();

  const recovered = await open("first");
  await search(recovered);
  await recovered.put({ id: "other", markdown: "stone bridge" });
  await search(recovered);
  await recovered.close();
  await search(await open("first"));
});

for (const path of ["hold", "tryHold", "breathe", "stepLock", "alone"]) {
  test(`${path} finishes a pending drop before returning the step`, async (t) => {
    const dir = await tempDir("drop-step");
    cleanupLast(t, dir);
    const store = await LanceStore.open(dir, { embedders: [new ScriptedEmbedder()], fields: {} });
    t.after(() => store.close());
    const long = path === "breathe" ? await store.hold() : undefined;
    const ledger = await store.ledger(true);
    const folder = join(dir, `${store.documentsTable}.lance`);
    await mkdir(folder);
    ledger.fact(DROPPING + store.documentsTable);
    const turn = { held: path === "alone" ? tryLock(dir, "upkeep") : undefined, did: [] };
    const acquire = async () => {
      if (long) {
        await store.breathe();
        return long;
      }
      if (path === "alone") {
        assert.ok(turn.held);
        return store["alone"](turn);
      }
      if (path === "stepLock") return store["stepLock"]();
      if (path === "tryHold") return store.tryHold();
      return store.hold();
    };
    try {
      const step = await acquire();
      assert.ok(step);
      try {
        assert.deepEqual(ledger.facts(DROPPING), []);
        assert.equal(existsSync(folder), false);
      } finally {
        await step.release();
      }
    } finally {
      turn.held?.release();
    }
  });
}
