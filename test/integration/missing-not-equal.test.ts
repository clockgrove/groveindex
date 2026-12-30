import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createKey, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { sha256Hex } from "../../src/source.ts";
import type { Fields, FilterTerm, Row } from "../../src/store.ts";
import { openClient } from "../helpers/client.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder } from "../helpers/source.ts";

const FIELDS = { kind: "string", rank: "number", release: "version" } as const satisfies Fields;

const sources: Array<{
  id: string;
  fields: Record<string, string | number>;
  sidecar?: Record<string, number>;
}> = [
  { id: "full", fields: { kind: "a", rank: 1, release: "1" }, sidecar: { tempo: 100 } },
  { id: "other", fields: { kind: "b", rank: 2, release: "2" }, sidecar: { tempo: 90 } },
  { id: "bare", fields: {} },
];
const documents = sources.map(({ id, fields, sidecar }) => {
  const sha256 = sha256Hex(id);
  return {
    id,
    uri: `urn:${id}`,
    version: "1",
    fields,
    ...(sidecar && { sidecar }),
    content: { sha256, views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }] },
  };
});

async function open(t: TestContext) {
  const dir = await tempDir("missing-not-equal");
  const index = await LocalIndex.open({
    dir,
    collection: "one",
    fields: FIELDS,
    embedder: new CountingEmbedder(),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  await index.sync({ documents });
  return index;
}

const ids = (page: { documents: Array<{ id: string }> }) => page.documents.map((d) => d.id).sort();

test("a caller's != keeps a document that lacks the field, for every field type", async (t) => {
  const index = await open(t);
  const cases: Array<[FilterTerm, string[]]> = [
    [{ field: "kind", op: "!=", value: "a" }, ["bare", "other"]],
    [{ field: "rank", op: "!=", value: 1 }, ["bare", "other"]],
    [{ field: "release", op: "!=", value: "1" }, ["bare", "other"]],
  ];
  for (const [term, expected] of cases) {
    assert.deepEqual(ids(await index.list({ filter: [term], limit: 10 })), expected, term.field);
  }
  for (const [where, expected] of [
    ["kind!=a", ["bare", "other"]],
    ["rank!=1", ["bare", "other"]],
    ["release!=1", ["bare", "other"]],
    ["tempo!=100", ["bare", "other"]],
  ] as Array<[string, string[]]>) {
    assert.deepEqual(ids(await index.list({ where, limit: 10 })), expected, where);
  }
});

test("the in-memory store keeps a document that lacks the field for != unless the term is an access term", async () => {
  const store = new MemoryStore();
  const row = (id: string, fields: Row["fields"]): Row => ({
    key: id,
    tree: "t",
    id,
    uri: id,
    view: "",
    viewKind: "image",
    path: id,
    sha256: "a",
    vectors: {},
    fields,
  });
  await store.upsert([row("has", { rank: 1, kind: "a" }), row("lacks", {})]);
  const found = async (filter: FilterTerm[]) =>
    (await store.query({ filter, limit: 10 })).map((h) => h.row.id);
  assert.deepEqual(await found([{ field: "rank", op: "!=", value: 2 }]), ["has", "lacks"]);
  assert.deepEqual(await found([{ field: "kind", op: "!=", value: "b" }]), ["has", "lacks"]);
  assert.deepEqual(await found([{ field: "rank", op: "!=", value: 2, access: true }]), ["has"]);
  assert.deepEqual(await found([{ field: "kind", op: "!=", value: "b", access: true }]), ["has"]);
});

test("a key's base filter != still hides a document that lacks the field", async (t) => {
  const index = await open(t);
  const number = createKey({
    scope: "read",
    label: "number",
    baseFilter: [{ field: "rank", op: "!=", value: 2 }],
  });
  const string = createKey({
    scope: "read",
    label: "string",
    baseFilter: [{ field: "kind", op: "!=", value: "b" }],
  });
  const server = await startServer({ indexes: [index], keys: [number.entry, string.entry] });
  t.after(() => server.close());
  for (const [key, variable] of [
    [number, "GIDX_TEST_MISSING_NUMBER"],
    [string, "GIDX_TEST_MISSING_STRING"],
  ] as const) {
    process.env[variable] = key.secret;
    t.after(() => {
      delete process.env[variable];
    });
    const client = await openClient({ url: server.url, keyVariable: variable, collection: "one" });
    assert.deepEqual(ids(await client.list({ limit: 10 })), ["full"]);
    assert.equal(await client.get({ id: "bare" }), null);
  }
});
