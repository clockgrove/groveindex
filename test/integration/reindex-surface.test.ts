import assert from "node:assert/strict";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { REINDEX_ANSWER, REINDEX_PLAN_ANSWER } from "../../src/answers.ts";
import { main } from "../../src/cli.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { createKey } from "../../src/keys.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { DEFAULT_KEY_VARIABLE } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

process.env[DEFAULT_KEY_VARIABLE] = bearer;

/** Prices of a real model, and no call: planning must not need the service. */
const next = () =>
  hostedEmbedder({
    route: "gateway",
    vendor: "openai",
    model: "text-embedding-3-large",
    key: { keyEnv: "NEXT_KEY" },
    env: { NEXT_KEY: "unused" },
    countTokens: (text) => text.length,
  });

async function served(t: TestContext) {
  const dir = await tempDir("reindex-surface");
  const part = createKey({ scope: "write", label: "part", collections: ["default"] });
  const reader = createKey({ scope: "read", label: "reader" });
  const server = await startServer({
    store: { dir: join(dir, "store") },
    embedder: new ScriptedEmbedder(),
    nextEmbedder: next(),
    fields: {},
    keys: [...keys, part.entry, reader.entry],
  });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  return { url: server.url, limited: [part.secret, reader.secret] };
}

async function gidx(...args: string[]) {
  let out = "";
  const write = (text: string) => {
    out += text;
  };
  const code = await main(args, { stdout: write, stderr: write });
  return { code, out };
}

it("plans a change of embedders with its price, only for a key to the whole index", async (t) => {
  const { url, limited } = await served(t);
  const client = new GroveIndexClient({ url, key: bearer });
  await client.put(["one", "two"].map((id) => ({ id, markdown: `Red lantern ${id}.` })));

  const plan = REINDEX_PLAN_ANSWER.parse(await client.reindex());
  assert.deepEqual([plan.state, plan.documents, plan.done], ["none", 2, 0]);
  const [space] = plan.spaces;
  assert.equal(space?.space, "gateway/openai/text-embedding-3-large");
  assert.ok(space.texts > 0);
  assert.ok(typeof plan.price === "object" && plan.price.usd > 0);
  assert.ok(plan.disk.neededBytes > 0 && plan.disk.freeBytes > 0);

  for (const key of limited)
    for (const [method, path] of [
      ["GET", "/v1/reindex"],
      ["POST", "/v1/reindex/start"],
    ] as const) {
      const headers = { authorization: `Bearer ${key}` };
      assert.equal((await fetch(url + path, { method, headers })).status, 403, path);
    }
  const headers = { authorization: `Bearer ${bearer}` };
  const unknown = await fetch(`${url}/v1/reindex/restart`, { method: "POST", headers });
  assert.equal(unknown.status, 404);

  const shown = await gidx("reindex", "--server", url);
  assert.equal(shown.code, 0, shown.out);
  assert.match(shown.out, /reindex: not started, 0 of 2 documents/);
  assert.match(shown.out, /price: \$/);
});

it("asks for one action and an indexed folder without a server", async (t) => {
  const both = await gidx("reindex", "--server", "http://127.0.0.1:1", "--start", "--back");
  assert.match(both.out, /Give one of/);
  const folder = await tempDir("unindexed");
  t.after(() => cleanup(folder));
  assert.match((await gidx("reindex", "--folder", folder)).out, /no recorded embedders/);
  assert.equal(REINDEX_ANSWER.safeParse({ state: "none" }).success, false);
});
