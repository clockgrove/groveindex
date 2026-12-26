import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { findAcross } from "../src/find-across.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import type { RouteFactory } from "../src/hosted/route.ts";
import { LocalIndex } from "../src/local.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const words = "lantern";
async function searches() {
  const dir = await tempDir("collection-words");
  const indexes: LocalIndex[] = [];
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  after(async () => {
    await server?.close();
    for (const index of indexes) await index.close();
    await cleanup(dir);
  });
  const requests: (string | Uint8Array)[][] = [];
  const factory: RouteFactory = ({ dimension }) => ({
    async embed(_kind, items) {
      requests.push(items);
      return items.map((item) => {
        const vector = new Array<number>(dimension).fill(0);
        vector[0] = 1;
        vector[1] = String(item).includes(words) ? 0 : 1;
        return vector;
      });
    },
  });
  for (const collection of ["west", "north", "east"]) {
    const embedder = hostedEmbedder(
      {
        route: "openai",
        vendor: "openai",
        model: "text-embedding-3-large",
        retention: "provider-terms",
        key: { keyEnv: "K" },
        env: { K: "test" },
      },
      { factory },
    );
    const index = await LocalIndex.open({
      dir: join(dir, collection),
      collection,
      embedder,
      fields: {},
    });
    indexes.push(index);
    await index.put([
      {
        id: "note",
        markdown: collection === "north" ? "A red lantern." : "A stone bridge.",
        fields: {},
      },
    ]);
  }
  server = await startServer({ indexes, keys });
  const { url } = server;
  const clients = indexes.map(
    ({ collection }) => new GroveIndexClient({ url, key: bearer, collection }),
  );
  requests.length = 0;
  const plain = await findAcross(clients, { words });
  const plainRequests = requests.splice(0);
  const enriched = await findAcross(clients, { words, passages: 2, context: 100 });
  return { plain, plainRequests, enriched, enrichedRequests: requests };
}

let results: Awaited<ReturnType<typeof searches>>;
before(async () => {
  results = await searches();
});

it("a plain search sends one request for three collections", () => {
  assert.deepEqual(results.plainRequests, [[words]]);
});

it("an enriched search returns passages and context with one request", () => {
  assert.deepEqual(results.enrichedRequests, [[words]]);
  assert.equal(results.enriched.hits.length, 3);
  for (const hit of results.enriched.hits) {
    assert.ok(hit.passages?.length);
    assert.ok(hit.context?.length);
  }
});

it("ranked hits keep score order and break ties by collection order", () => {
  assert.deepEqual(
    results.plain.hits.map((h) => [h.collection, h.id, h.rank]),
    [
      ["north", "note", 1],
      ["west", "note", 2],
      ["east", "note", 3],
    ],
  );
  assert.deepEqual(
    results.enriched.hits.map(({ passages, context, ...hit }) => hit),
    results.plain.hits,
  );
});
