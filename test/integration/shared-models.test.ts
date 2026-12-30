import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { createKey } from "../../src/keys.ts";
import { cacheLimit } from "../../src/lance-store/session.ts";
import { LocalIndex } from "../../src/local.ts";
import { startServer } from "../../src/server.ts";
import { sharedCollections } from "../../src/shared-collections.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("concurrent shared opens reuse the search models and cache budget", async () => {
  const folder = await tempDir("shared-models");
  const settings = {
    backend: "shared",
    folder,
    index: folder,
    collection: "one",
    embedder: "scripted",
    cacheLimit: 67108864,
  } as const;
  const collections = await sharedCollections(settings, { settings });
  const { entry, secret } = createKey({ scope: "write", label: "shared" });
  try {
    assert.equal(cacheLimit(), settings.cacheLimit);
    const server = await startServer({
      listen: false,
      keys: [entry],
      log: () => {},
      indexes: collections.indexes,
      cacheLimit: settings.cacheLimit,
      shared: { open: collections.open, armed: Promise.resolve(), stop() {} },
    });
    try {
      await server.warm();
      const client = (collection: string) =>
        new GroveIndexClient({
          url: server.url,
          key: secret,
          collection,
          fetch: (url, init) => server.fetch(new Request(url, init)),
        });
      assert.equal((await client("one").reindex()).state, "none");
      const open = (fields: Record<string, string>) =>
        server.fetch(
          new Request(server.url + "/shared/open", {
            method: "POST",
            headers: { authorization: "Bearer " + secret, "content-type": "application/json" },
            body: JSON.stringify({ collection: "two", fields }),
          }),
        );
      const replies = await Promise.all([open({ weight: "number" }), open({ weight: "number" })]);
      assert.deepEqual(
        replies.map((r) => r.status),
        [200, 200],
      );
      assert.equal((await client("two").controlReindex("finish")).state, "none");
      for (const mismatch of [await open({ weight: "string" }), await open({})]) {
        assert.equal(mismatch.status, 400);
        assert.match(JSON.parse(await mismatch.text()).error.message, /Field "weight"/);
      }
      assert.equal(collections.indexes.length, 2);
      const [a, b] = collections.indexes;
      assert.ok(a instanceof LocalIndex && b instanceof LocalIndex);
      assert.equal(a.spaces.length, b.spaces.length);
      assert.ok(a.spaces.length > 0);
      for (const [i, space] of a.spaces.entries()) assert.equal(b.spaces[i], space);
      assert.equal(cacheLimit(), settings.cacheLimit);
    } finally {
      await server.close();
    }
  } finally {
    await collections.close();
    await cleanup(folder);
  }
});
