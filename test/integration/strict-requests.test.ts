import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { createKey, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { FIND_SCHEMA, FIND_PATH, OPERATIONS, REQUEST_SCHEMAS } from "../../src/wire.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "../helpers/source.ts";

type Node = Record<string, unknown>;

function looseObjects(node: unknown, path: string, found: string[]): void {
  if (Array.isArray(node)) {
    node.forEach((item, i) => looseObjects(item, `${path}[${i}]`, found));
    return;
  }
  if (typeof node !== "object" || node === null) return;
  const n = node as Node;
  if (n.properties && n.additionalProperties !== false) found.push(path);
  for (const [key, value] of Object.entries(n)) looseObjects(value, `${path}.${key}`, found);
}

test("every request schema refuses unknown keys at every level", () => {
  const schemas: Record<string, z.ZodType> = { "/find": FIND_SCHEMA };
  for (const op of OPERATIONS) schemas[op] = REQUEST_SCHEMAS[op];
  for (const [name, schema] of Object.entries(schemas)) {
    const json = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    const found: string[] = [];
    looseObjects(json, name, found);
    assert.deepEqual(found, [], `${name} has objects that accept unknown keys`);
  }
});

const sha = "a".repeat(64);

async function serve(t: { after: (f: () => unknown) => void }) {
  const dir = await tempDir("strict-requests");
  const index = await LocalIndex.open({
    dir,
    collection: "one",
    fields: FIELDS,
    embedder: new CountingEmbedder(),
  });
  const key = createKey({ scope: "write", label: "writer" });
  const server = await startServer({ indexes: [index], keys: [key.entry] });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  const post = async (path: string, body: unknown) => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = (await response.json()) as { error: { code: string; message: string } };
    return { status: response.status, ...json.error };
  };
  return post;
}

test("a server names the unknown key of any request", async (t) => {
  const post = await serve(t);
  for (const op of OPERATIONS) {
    const answer = await post(`/v1/collections/one/${op}`, { notAnOption: 1 });
    assert.equal(answer.status, 400, op);
    assert.equal(answer.code, "invalid_input", op);
    assert.match(answer.message, /"notAnOption"/, op);
  }
  const across = await post(FIND_PATH, { collections: ["one"], notAnOption: 1 });
  assert.equal(across.status, 400);
  assert.equal(across.code, "invalid_input");
  assert.match(across.message, /"notAnOption"/);
});

test("a server names unknown keys nested in a request", async (t) => {
  const post = await serve(t);
  const cases: [string, unknown, string][] = [
    ["/v1/collections/one/find", { filters: [] }, "filters"],
    [FIND_PATH, { collections: ["one"], filters: [] }, "filters"],
    [
      "/v1/collections/one/find",
      { filter: [{ field: "kind", op: "=", value: "a", extra: 1 }] },
      "extra",
    ],
    ["/v1/collections/one/find", { like: { id: "x", extra: 1 } }, "extra"],
    ["/v1/collections/one/find", { like: { id: "x", bogus: 1 } }, "bogus"],
    [
      "/v1/collections/one/find",
      { filter: [{ field: "kind", op: "=", value: "a", access: true }] },
      "access",
    ],
    ["/v1/collections/one/find", { like: [{ sha256: sha, extra: 1 }] }, "extra"],
    [
      "/v1/collections/one/sync",
      {
        documents: [
          {
            id: "a",
            uri: "urn:a",
            version: "1",
            content: { sha256: sha, views: [{ view: "v", sha256: sha, extra: 1 }] },
          },
        ],
      },
      "extra",
    ],
    [
      "/v1/collections/one/sync",
      { documents: [{ id: "a", uri: "urn:a", version: "1", provenance: { extra: 1 } }] },
      "extra",
    ],
  ];
  for (const [path, body, key] of cases) {
    const answer = await post(path, body);
    assert.equal(answer.status, 400, JSON.stringify(body));
    assert.equal(answer.code, "invalid_input");
    assert.match(answer.message, new RegExp(`"${key}"`), JSON.stringify(body));
  }
});
