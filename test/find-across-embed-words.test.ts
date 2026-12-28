import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { findAcross } from "../src/find-across.ts";
import { createKey } from "../src/keys.ts";
import { LocalIndex } from "../src/local.ts";
import { syncSource } from "../src/sync-source.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder } from "./helpers/source.ts";

async function setup(t: TestContext, first: string, media = false, fetcher = fetch) {
  const dir = await tempDir("embed-words");
  const indexes: LocalIndex[] = [];
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  t.after(async () => {
    await server?.close();
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });

  async function open(collection: string) {
    const embedder = Object.assign(new CountingEmbedder(), { paid: true });
    const index = await LocalIndex.open({ dir, collection, embedder, fields: { kind: "string" } });
    indexes.push(index);
    if (media) {
      const image = Buffer.from("A red lantern.");
      await syncSource(index, {
        async list() {
          return [
            {
              id: collection,
              uri: `doc://${collection}`,
              path: "note.png",
              version: "1",
              fields: { kind: "visible" },
            },
          ];
        },
        async load() {
          return { bytes: image, views: [{ view: "", image }] };
        },
      });
    } else
      await index.put([{ id: "note", markdown: "A red lantern.", fields: { kind: "visible" } }]);
    embedder.reset();
    return embedder;
  }

  const enabled = await open("enabled");
  const disabled = await open("disabled");
  const key = createKey({
    scope: "read",
    label: "filtered",
    baseFilter: [{ field: "kind", op: "=", value: "visible" }],
  });
  server = await startServer({ indexes, keys: [...keys, key.entry] });
  const options = { url: server.url, fetch: fetcher };
  const clientsFor = (key: string) => [
    new GroveIndexClient({ ...options, key, collection: "enabled" }),
    new GroveIndexClient({ ...options, key, collection: "disabled", embedWords: false }),
  ];
  const clients = clientsFor(bearer);
  const filtered = clientsFor(key.secret);
  if (first === "disabled") {
    clients.reverse();
    filtered.reverse();
  }
  return { clients, filtered, enabled, disabled };
}

// Reproduce the 1.x schema rejection. All actual searches use the running server.
const older: typeof fetch = async (url, init) => {
  if (typeof init?.body === "string" && "skipWordEmbedding" in JSON.parse(init.body)) {
    const issues = [{ code: "unrecognized_keys", keys: ["skipWordEmbedding"], path: [] }];
    return Response.json(
      {
        error: {
          code: "invalid_input",
          message: 'Unknown key "skipWordEmbedding" in the request body.',
          details: { issues },
        },
      },
      { status: 400 },
    );
  }
  return fetch(url, init);
};

for (const first of ["enabled", "disabled"]) {
  test(`findAcross respects each client's embedWords with ${first} first`, async (t) => {
    const { clients, enabled, disabled } = await setup(t, first);
    const result = await findAcross(clients, { words: "lantern", mode: "vector" });
    assert.equal(disabled.texts, 0);
    assert.equal(enabled.texts, 1);
    assert.deepEqual(
      result.hits.map(({ collection, id }) => [collection, id]),
      [["enabled", "note"]],
    );
  });

  test(`older strict servers respect embedWords with ${first} first`, async (t) => {
    const { clients, enabled, disabled } = await setup(t, first, false, older);
    const result = await findAcross(clients, { words: "lantern", mode: "vector" });
    assert.equal(disabled.texts, 0);
    assert.equal(enabled.texts, 1);
    assert.deepEqual(
      result.hits.map(({ collection, id }) => [collection, id]),
      [["enabled", "note"]],
    );
  });

  for (const like of [
    { id: "disabled" },
    { image: Buffer.from("A red lantern.").toString("base64") },
  ]) {
    test(`older strict servers resolve filtered ${"id" in like ? "stored" : "image"} examples with ${first} first`, async (t) => {
      const { filtered, enabled, disabled } = await setup(t, first, true, older);
      const result = await findAcross(filtered, { like, words: "lantern", mode: "vector" });
      assert.equal(disabled.texts, 0);
      assert.equal(enabled.texts, 1);
      assert.deepEqual(
        result.indexes.map((i) => i.collection),
        first === "enabled" ? ["enabled", "disabled"] : ["disabled", "enabled"],
      );
      assert.deepEqual(
        result.hits.map((h) => h.collection),
        ["enabled", "disabled"],
      );
      for (const hit of result.hits) {
        assert.ok(hit.signals.some((s) => s.example === 0));
        assert.equal(
          hit.signals.some((s) => s.example === undefined),
          hit.collection === "enabled",
        );
      }
    });
  }

  test(`filtered stored examples work with ${first} first`, async (t) => {
    const { filtered, enabled, disabled } = await setup(t, first, true);
    const like = { id: "disabled" };
    for (const query of [{ like }, { like, words: "lantern" }]) {
      const result = await findAcross(filtered, query);
      assert.deepEqual(result.hits.map((hit) => hit.collection).sort(), ["disabled", "enabled"]);
      assert.equal(disabled.texts, 0);
      assert.equal(enabled.texts, query.words ? 1 : 0);
    }
  });

  test(`mixed clients share one embedding for passages and context with ${first} first`, async (t) => {
    const { clients, enabled, disabled } = await setup(t, first);
    const result = await findAcross(clients, { words: "lantern", passages: 2, context: 100 });
    assert.equal(disabled.texts, 0);
    assert.equal(enabled.texts, 1);
    assert.equal(result.hits.length, 2);
    for (const hit of result.hits) {
      assert.ok(hit.passages?.length);
      assert.ok(hit.context?.length);
    }
  });
}
