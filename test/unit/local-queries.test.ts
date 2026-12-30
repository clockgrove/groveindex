import assert from "node:assert/strict";
import { after, it } from "node:test";
import { embedQueriesHere, hostedEmbedder } from "../../src/hosted/embedder.ts";
import { openIndex } from "../../src/index.ts";
import { lazyQueries } from "../../src/lazy-model.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

const vector = (text: string) =>
  Array.from({ length: 768 }, (_, i) => (text.includes("lantern") === i % 2 > 0 ? 1 : 0));

it("embeds documents at Cloudflare and the words of a search with the local copy", async () => {
  const sent: { text: string[]; pooling?: string }[] = [];
  const embedder = hostedEmbedder({
    route: "cloudflare",
    vendor: "baai",
    model: "bge-base-en-v1.5",
    key: { keyEnv: "TOKEN" },
    env: { TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a", CLOUDFLARE_GATEWAY_ID: "g" },
    fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      sent.push(body);
      return Response.json({ success: true, result: { data: body.text.map(vector) } });
    },
  });
  const { id, revision } = embedder;
  const asked: string[] = [];
  let loads = 0;
  embedQueriesHere(
    embedder,
    lazyQueries(async () => {
      loads++;
      return {
        embedQueries: async (texts) => {
          asked.push(...texts);
          return texts.map((text) => Float32Array.from(vector(text), (x) => x / Math.sqrt(384)));
        },
      };
    }),
  );
  assert.deepEqual({ id: embedder.id, revision: embedder.revision }, { id, revision });

  const dir = await tempDir("local-queries-");
  dirs.push(dir);
  const index = await openIndex({ backend: "local", dir, embedder, embedWords: false, fields: {} });
  const long = (word: string) => `${word} `.repeat(400);
  await index.put([
    { id: "lantern", markdown: long("lantern") },
    { id: "bridge", markdown: long("bridge") },
  ]);
  assert.ok(sent.some(({ text }) => text.length > 1));
  assert.ok(sent.every(({ pooling }) => pooling === "cls"));
  assert.equal((await index.describe()).spaces[0]?.localQueries, true);

  const before = sent.length;
  assert.equal(await index.ready?.(), false);
  await index.warm?.();
  assert.equal(await index.ready?.(), true);
  // Neither the setting nor the query stops words that go nowhere.
  const found = await index.find({ words: "a lantern", mode: "vector", embedQuery: false });
  assert.equal(found.hits[0]?.id, "lantern");
  assert.deepEqual(asked, ["a lantern"]);
  assert.equal(loads, 1);
  assert.equal(sent.length, before);
  await index.close?.();
});
