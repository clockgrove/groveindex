import assert from "node:assert/strict";
import { it } from "node:test";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { keys } from "./helpers/access.ts";

it("requires a store probe for keyless readiness", async (t) => {
  const store = new MemoryStore();
  const index = await LocalIndex.open({
    dir: ".",
    fields: {},
    store,
    embedder: new ScriptedEmbedder(),
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    index.close();
  });
  const url = server.url + "/readyz";
  assert.equal((await fetch(url)).status, 200);
  Object.defineProperty(store, "ready", { value: undefined });
  store.format = async () => {
    throw new Error("unreachable");
  };
  const response = await fetch(url);
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "");
});
