import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { CANARY_TEXT, CANARY_VIEW, checkDrift, storedCanary } from "../../src/canary.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { embedderKey } from "../../src/embedder.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteClient, RouteFactory } from "../../src/hosted/route.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const TEXTS: Record<string, string> = {
  lantern: "red lantern glowing on a wooden porch",
  crystal: "blue crystal cluster inside a dark cave",
};

function textSource(texts: Record<string, string>): Source {
  return {
    async list() {
      return Object.entries(texts).map(([id, text]) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.txt`,
        version: text,
        text,
        fields: {},
      }));
    },
    async load() {
      return { bytes: new Uint8Array([1]), views: [] };
    },
  };
}

function scripted() {
  const sent: string[] = [];
  const state = { shift: 0 };
  const factory: RouteFactory = (ctx) => {
    const client: RouteClient = {
      async embed(_kind, items) {
        return items.map((item) => {
          const text = String(item);
          sent.push(text);
          const v = new Array<number>(ctx.dimension).fill(0);
          v[text.length % ctx.dimension] = 1;
          if (text === CANARY_TEXT && state.shift) v[(state.shift * 5) % ctx.dimension] = 1;
          return v;
        });
      },
    };
    return client;
  };
  const canaries = () => sent.filter((t) => t === CANARY_TEXT).length;
  return { sent, state, factory, canaries };
}

const words = (t: string) => t.split(" ").length;

describe("a hosted space stores a canary and reports drift only when asked", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open() {
    const dir = await tempDir("canary");
    dirs.push(dir);
    const rec = scripted();
    const hosted = hostedEmbedder(
      {
        route: "openai",
        retention: "provider-terms",
        vendor: "openai",
        model: "text-embedding-3-large",
        key: { keyEnv: "K" },
        env: { K: "sk-1" },
        countTokens: words,
      },
      { factory: rec.factory },
    );
    const paid = new ScriptedEmbedder(16, { paid: true, inputs: ["text"] });
    const fields = {};
    const store = new MemoryStore();
    const index = await LocalIndex.open({
      dir,
      collection: "c",
      embedder: paid,
      spaces: [hosted],
      fields,
      store,
    });
    locals.push(index);
    return { rec, hosted, paid, store, index };
  }

  it("counts the canary in pending, stores it on the first sync and never again", async () => {
    const { rec, hosted, paid, store, index } = await open();
    const before = await pendingSource(index, textSource(TEXTS));
    const mine = before.spaces.find((s) => s.units?.tokens !== undefined);
    const tokens = Object.values(TEXTS).reduce((n, t) => n + words(t), words(CANARY_TEXT));
    assert.equal(mine?.units?.texts, 3);
    assert.equal(mine?.units?.tokens, tokens);
    const other = before.spaces.find((s) => s !== mine);
    assert.equal(other?.units?.texts ?? 2, 2);
    assert.equal(rec.sent.length, 0);

    const synced = await syncSource(index, textSource(TEXTS));
    assert.equal(rec.canaries(), 1);
    // The sync counts the canary it embedded, as pending() did before it.
    assert.equal(synced.embeddedTexts, before.texts);
    const [hit] = await store.cachedVectors(embedderKey(hosted), [
      { sha256: sha256Hex(CANARY_TEXT), view: CANARY_VIEW },
    ]);
    assert.equal(hit?.vec.length, hosted.dimension);
    assert.equal(await storedCanary(store, paid), undefined);

    const after = await pendingSource(index, textSource(TEXTS));
    assert.equal(after.texts, 0);
    await syncSource(index, textSource({ ...TEXTS, bridge: "old stone bridge over a river" }));
    assert.equal(rec.canaries(), 1);
  });

  it("re-embeds the canary only in checkDrift and reports the cosine", async () => {
    const { rec, hosted, paid, store, index } = await open();
    assert.deepEqual(await checkDrift(store, [paid, hosted]), [{ space: hosted.id, cosine: null }]);
    assert.equal(rec.sent.length, 0);

    await syncSource(index, textSource(TEXTS));
    const n = rec.sent.length;
    const same = await checkDrift(store, [paid, hosted]);
    assert.equal(rec.sent.length, n + 1);
    assert.equal(same.length, 1);
    assert.ok(Math.abs((same[0]?.cosine ?? 0) - 1) < 1e-6);

    rec.state.shift = 3;
    const moved = await checkDrift(store, [hosted]);
    assert.equal(typeof moved[0]?.cosine, "number");
    assert.ok((moved[0]?.cosine ?? 1) < 0.99);
    assert.equal(rec.canaries(), 3);
  });

  it("gives a paid embedder without a hosted descriptor no canary and no drift entry", async () => {
    const { paid, store, index } = await open();
    await syncSource(index, textSource(TEXTS));
    assert.equal(await storedCanary(store, paid), undefined);
    assert.deepEqual(
      (await checkDrift(store, [paid])).map((d) => d.space),
      [],
    );
  });
});
