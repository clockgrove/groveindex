import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, startServer } from "../src/index.ts";
import { LocalIndex } from "../src/local.ts";
import { openClient } from "./helpers/client.ts";
import { sha256Hex } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

test("a forwarding server preserves access terms for examples and missing values", async (t) => {
  const dir = await tempDir("access-forward");
  const collection = "one";
  const index = await LocalIndex.open({
    dir,
    collection,
    fields: FIELDS,
    embedder: new CountingEmbedder(),
  });
  const upstream = createKey({ scope: "read", label: "upstream" });
  const filtered = createKey({
    scope: "read",
    label: "filtered",
    baseFilter: [{ field: "kind", op: "!=", value: "hidden" }],
  });
  const keyVariable = "GIDX_TEST_FORWARD";
  process.env[keyVariable] = upstream.secret;
  t.after(async () => {
    delete process.env[keyVariable];
    index.close();
    await cleanup(dir);
  });
  await index.sync({
    documents: ["visible", "hidden", "missing"].map((id) => {
      const sha256 = sha256Hex(id);
      return {
        id,
        uri: "urn:" + id,
        version: "1",
        ...(id !== "missing" && { fields: { kind: id } }),
        content: {
          sha256,
          views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
        },
      };
    }),
  });
  const origin = await startServer({ indexes: [index], keys: [upstream.entry] });
  try {
    const remote = await openClient({ url: origin.url, keyVariable, collection });
    const proxy = await startServer({ indexes: [remote], keys: [filtered.entry] });
    try {
      const clientVariable = "GIDX_TEST_FORWARD_CLIENT";
      process.env[clientVariable] = filtered.secret;
      t.after(() => {
        delete process.env[clientVariable];
      });
      const client = await openClient({
        url: proxy.url,
        keyVariable: clientVariable,
        collection,
      });
      await assert.rejects(client.find({ like: { id: "hidden" } }), { code: "invalid_input" });
      const result = await client.find({ like: { id: "visible" } });
      assert.deepEqual(
        result.hits.map((hit) => hit.id),
        ["visible"],
      );
      assert.equal(await client.get({ id: "missing" }), null);
    } finally {
      await proxy.close();
    }
  } finally {
    await origin.close();
  }
});

test("a forwarding server hides a document missing a number field from a != base filter", async (t) => {
  const dir = await tempDir("access-forward-number");
  const collection = "one";
  const index = await LocalIndex.open({
    dir,
    collection,
    fields: { ...FIELDS, rank: "number" },
    embedder: new CountingEmbedder(),
  });
  const upstream = createKey({ scope: "read", label: "upstream" });
  const filtered = createKey({
    scope: "read",
    label: "filtered",
    baseFilter: [{ field: "rank", op: "!=", value: 1 }],
  });
  const keyVariable = "GIDX_TEST_FORWARD_NUMBER";
  const clientVariable = "GIDX_TEST_FORWARD_NUMBER_CLIENT";
  process.env[keyVariable] = upstream.secret;
  process.env[clientVariable] = filtered.secret;
  t.after(async () => {
    delete process.env[keyVariable];
    delete process.env[clientVariable];
    index.close();
    await cleanup(dir);
  });
  await index.sync({
    documents: ["shown", "missing"].map((id) => {
      const sha256 = sha256Hex(id);
      return {
        id,
        uri: "urn:" + id,
        version: "1",
        ...(id === "shown" && { fields: { rank: 2 } }),
        content: {
          sha256,
          views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
        },
      };
    }),
  });
  const origin = await startServer({ indexes: [index], keys: [upstream.entry] });
  try {
    const remote = await openClient({ url: origin.url, keyVariable, collection });
    const proxy = await startServer({ indexes: [remote], keys: [filtered.entry] });
    try {
      const client = await openClient({ url: proxy.url, keyVariable: clientVariable, collection });
      const found = await client.find({ like: { id: "shown" } });
      assert.deepEqual(
        found.hits.map((hit) => hit.id),
        ["shown"],
      );
      const listed = await client.list({});
      assert.deepEqual(
        listed.documents.map((d) => d.id),
        ["shown"],
      );
      assert.equal(await client.get({ id: "missing" }), null);
      assert.equal((await client.get({ id: "shown" }))?.id, "shown");
    } finally {
      await proxy.close();
    }
  } finally {
    await origin.close();
  }
});
