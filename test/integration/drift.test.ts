import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { CANARY_TEXT } from "../../src/canary.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { syncSource } from "../../src/sync-source.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteClient, RouteFactory } from "../../src/hosted/route.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { openClient } from "../helpers/client.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import type { Source } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_DRIFT_TEST_KEY";
process.env[KEY_VARIABLE] = KEY;

const TEXTS: Record<string, string> = {
  lantern: "red lantern glowing on a wooden porch",
  crystal: "blue crystal cluster inside a dark cave",
};

const source: Source = {
  async list() {
    return Object.entries(TEXTS).map(([id, text]) => ({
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
  return { sent, state, factory };
}

describe("status reports drift only when asked", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open(hosted: boolean) {
    const dir = await tempDir("drift");
    dirs.push(dir);
    const rec = scripted();
    const space = hostedEmbedder(
      {
        route: "openai",
        retention: "provider-terms",
        vendor: "openai",
        model: "text-embedding-3-large",
        key: { keyEnv: "K" },
        env: { K: "sk-1" },
        countTokens: (t) => t.split(" ").length,
      },
      { factory: rec.factory },
    );
    const fields = {};
    const index = await LocalIndex.open({
      dir,
      collection: "c",
      embedder: new ScriptedEmbedder(16, { paid: true, inputs: ["text"] }),
      spaces: hosted ? [space] : [],
      fields,
      store: new MemoryStore(),
    });
    locals.push(index);
    await syncSource(index, source);
    rec.sent.length = 0;
    return { rec, space, index };
  }

  it("embeds nothing by default and the canary once when asked", async () => {
    const { rec, space, index } = await open(true);
    const plain = await index.status();
    assert.equal(plain.drift, undefined);
    assert.equal(rec.sent.length, 0);

    const asked = await index.status({ checkDrift: true });
    assert.deepEqual(rec.sent, [CANARY_TEXT]);
    assert.equal(asked.drift?.length, 1);
    assert.equal(asked.drift?.[0]?.space, space.id);
    assert.ok(Math.abs((asked.drift?.[0]?.cosine ?? 0) - 1) < 1e-6);

    rec.state.shift = 3;
    const moved = (await index.status({ checkDrift: true })).drift?.[0]?.cosine;
    assert.equal(typeof moved, "number");
    assert.ok((moved ?? 1) < 0.99);
  });

  it("reports an empty drift when the index has no hosted space", async () => {
    const { index } = await open(false);
    assert.deepEqual((await index.status({ checkDrift: true })).drift, []);
  });

  it("passes checkDrift over HTTP and embeds nothing for another key", async () => {
    const { rec, space, index } = await open(true);
    const server = await startServer({
      indexes: [index as Index],
      keys,
      host: "127.0.0.1",
    });
    servers.push(server);
    const remote = await openClient({
      url: server.url,
      keyVariable: KEY_VARIABLE,
      collection: "c",
    });
    assert.equal((await remote.status()).drift, undefined);
    assert.equal(rec.sent.length, 0);

    const drift = (await remote.status({ checkDrift: true })).drift;
    assert.equal(rec.sent.length, 1);
    assert.equal(drift?.[0]?.space, space.id);
    assert.ok(Math.abs((drift?.[0]?.cosine ?? 0) - 1) < 1e-6);

    const response = await fetch(`${server.url}/v1/collections/c/status`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ checkdrift: true }),
    });
    // Only `checkDrift` asks: a misspelled key is an error, and sends nothing.
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error?: { code?: string; message?: string } };
    assert.equal(body.error?.code, "invalid_input");
    assert.match(body.error?.message ?? "", /checkdrift/);
    assert.equal(rec.sent.length, 1);
  });
});
