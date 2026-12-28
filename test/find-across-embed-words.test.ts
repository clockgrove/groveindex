import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { findAcross } from "../src/find-across.ts";
import { LocalIndex } from "../src/local.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder } from "./helpers/source.ts";

for (const first of ["enabled", "disabled"]) {
  test(`findAcross respects each client's embedWords with ${first} first`, async (t) => {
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
      const index = await LocalIndex.open({ dir, collection, embedder, fields: {} });
      indexes.push(index);
      await index.put([{ id: "note", markdown: "A red lantern." }]);
      embedder.reset();
      return embedder;
    }

    const enabled = await open("enabled");
    const disabled = await open("disabled");
    server = await startServer({ indexes, keys });
    const options = { url: server.url, key: bearer };
    const clients = [
      new GroveIndexClient({ ...options, collection: "enabled" }),
      new GroveIndexClient({ ...options, collection: "disabled", embedWords: false }),
    ];
    if (first === "disabled") clients.reverse();

    const result = await findAcross(clients, { words: "lantern", mode: "vector" });
    assert.equal(disabled.texts, 0);
    assert.equal(enabled.texts, 1);
    assert.deepEqual(
      result.hits.map(({ collection, id }) => [collection, id]),
      [["enabled", "note"]],
    );
  });
}
