import assert from "node:assert/strict";
import { it } from "node:test";
import { BENCH_FIELDS, build } from "../bench/container/build.ts";
import { collection, sentences } from "../bench/container/collection.ts";
import { quality, vectorsOf } from "../bench/container/quality.ts";
import { GroveIndexClient, mintToken } from "../src/client.ts";
import { syncSource } from "../src/sync-source.ts";
import { type Embedder, normalize } from "../src/embedder.ts";
import { createSigningKeyPair } from "../src/keys.ts";
import { LanceStore } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { SURFACE_FIELDS } from "../src/surface.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

/** Texts that share words are near each other. */
const words: Embedder = {
  id: "words",
  revision: "1",
  dimension: 32,
  async embedTexts(texts) {
    return texts.map((text) => {
      const vector = new Float32Array(32);
      for (const word of text.toLowerCase().match(/\p{L}{4,}/gu) ?? ["none"]) {
        let hash = 7;
        for (const c of word) hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
        vector[hash % 32]! += hash & 32 ? 1 : -1;
      }
      vector[0]! += 0.01;
      return normalize(vector);
    });
  },
};

it("finds the nearest through a server, with tokens limited by a filter or to a collection", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("bench-quality");
  t.after(() => cleanup(dir));
  await build({ store: { dir }, spaces: [words], documents: 8_000 });
  const lines = await sentences();
  const fields = { ...SURFACE_FIELDS, ...BENCH_FIELDS };
  // The build keeps a bucket's tables, as the deployed server reads them from one.
  const store = await LanceStore.open(dir, {
    embedders: [words],
    fields,
    bucketTables: true,
  });
  const open = (name: string) =>
    LocalIndex.open({ dir, collection: name, embedder: words, fields, store });
  // A small collection whose texts are all about topics, so that its vectors lie together.
  const small = await open("small");
  t.after(() => small.close());
  const all = collection(4_000, lines);
  await syncSource(small, {
    ...all,
    list: async (...args) => (await all.list(...args)).filter(({ id }) => id.endsWith("0")),
  });
  const large = await open("default");
  t.after(() => large.close());
  const signing = createSigningKeyPair({ maxTokenLifetimeS: 300 });
  const server = await startServer({
    indexes: [large, small],
    keys: [],
    signingKeys: [signing.entry],
    tokenLifetimeCeilingS: 300,
  });
  t.after(() => server.close());
  for (const name of ["default", "small"]) {
    const client = async (filter: Parameters<typeof mintToken>[0]["filter"], at = name) =>
      new GroveIndexClient({
        url: server.url,
        collection: at,
        key: await mintToken({
          privateKey: signing.secret,
          keyId: signing.entry.keyId,
          expiresAt: Math.floor(Date.now() / 1000) + 240,
          collections: [name],
          ...(filter?.length && { filter }),
        }),
      });
    await quality(
      {
        find: async (query, limit) => (await client(limit)).find(query),
        embed: async (text) => (await words.embedTexts([text]))[0]!,
        vectors: await vectorsOf(dir, name),
        lines,
        log: (line) => t.diagnostic(`${name} ${line}`),
      },
      20,
    );
    const other = await client([], name === "small" ? "default" : "small");
    await assert.rejects(other.find({ words: "lantern" }), { code: "forbidden" });
  }
});

it("finds the nearest texts and pictures of a server with a space for each", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("bench-quality");
  t.after(() => cleanup(dir));
  const pictures = new ScriptedEmbedder();
  const spaces = [pictures, words];
  await build({ store: { dir }, spaces, documents: 1_000 });
  const index = await LocalIndex.open({
    dir,
    embedder: pictures,
    spaces: [words],
    fields: { ...SURFACE_FIELDS, ...BENCH_FIELDS },
    store: await LanceStore.open(dir, {
      embedders: spaces,
      fields: { ...SURFACE_FIELDS, ...BENCH_FIELDS },
      bucketTables: true,
    }),
  });
  t.after(() => index.close());
  for (const [space, kind] of [
    [words, "text"],
    [pictures, "image"],
  ] as const)
    t.diagnostic(
      await quality(
        {
          find: (query, limit) =>
            index.find({ ...query, filter: [...(query.filter ?? []), ...limit] }),
          embed: async (text) => (await space.embedTexts([text]))[0]!,
          vectors: await vectorsOf(dir, "default", { space: space.id, kind }),
          lines: await sentences(),
          space: space.id,
          pictures: kind === "image",
          log: (line) => t.diagnostic(line),
        },
        10,
      ),
    );
});
