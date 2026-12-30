import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import type { Index } from "../../src/contract/index-interface.ts";
import { findAcross } from "../../src/find-across.ts";
import { LocalIndex } from "../../src/local.ts";
import { openApi } from "../../src/openapi.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { openClient } from "../helpers/client.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const KEY_VARIABLE = "GROVEINDEX_MERGE_INTERNAL_KEY";
process.env[KEY_VARIABLE] = bearer;

type Schemas = Record<string, { properties?: Record<string, { description?: string }> }>;

function assertInternal(document: unknown) {
  const schemas = (document as { components: { schemas: Schemas } }).components.schemas;
  for (const name of ["FindRequest", "FindCollectionsRequest"]) {
    const description = schemas[name]?.properties?.merge?.description ?? "";
    assert.match(description, /Internal/, name);
    assert.match(description, /1\.x/, name);
  }
}

async function serve(t: TestContext, collection: string) {
  const dir = await tempDir("merge-internal");
  const index = await LocalIndex.open({
    dir,
    collection,
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  await index.put([{ id: `${collection}-doc`, markdown: "A red lantern." }]);
  const server = await startServer({ indexes: [index], keys, host: "127.0.0.1" });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return server;
}

it("describes merge as internal and outside the 1.x promise", () => {
  assertInternal(openApi());
});

it("serves the same description", async (t) => {
  const server = await serve(t, "one");
  const response = await fetch(`${server.url}/v1/openapi.json`, {
    headers: { authorization: `Bearer ${bearer}` },
  });
  assertInternal(await response.json());
});

it("accepts merge from findAcross over servers at different addresses", async (t) => {
  const a = await serve(t, "one");
  const b = await serve(t, "two");
  const clients: Index[] = [];
  for (const [server, collection] of [
    [a, "one"],
    [b, "two"],
  ] as const) {
    clients.push(
      (await openClient({ url: server.url, keyVariable: KEY_VARIABLE, collection })) as Index,
    );
  }
  const { hits } = await findAcross(clients, { words: "lantern", limit: 10 });
  assert.deepEqual(hits.map((h) => h.collection).sort(), ["one", "two"]);
});
