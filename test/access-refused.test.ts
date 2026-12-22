import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, startServer } from "../src/index.ts";
import { LocalIndex } from "../src/local.ts";
import { sha256Hex } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "./helpers/source.ts";

async function serve(t: { after: (f: () => unknown) => void }) {
  const dir = await tempDir("access-refused");
  const index = await LocalIndex.open({
    dir,
    collection: "one",
    fields: FIELDS,
    embedder: new CountingEmbedder(),
  });
  await index.sync({
    documents: ["visible", "hidden", "missing"].map((id) => {
      const sha256 = sha256Hex(id);
      return {
        id,
        uri: `urn:${id}`,
        version: "1",
        ...(id !== "missing" && { fields: { kind: id } }),
        content: {
          sha256,
          views: [{ view: "v", sha256, image: Buffer.from(id).toString("base64") }],
        },
      };
    }),
  });
  const key = createKey({
    scope: "read",
    label: "filtered",
    baseFilter: [{ field: "kind", op: "!=", value: "hidden" }],
  });
  const server = await startServer({ indexes: [index], keys: [key.entry] });
  t.after(async () => {
    await server.close();
    index.close();
    await cleanup(dir);
  });
  return async (path: string, body: unknown) => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: { authorization: `Bearer ${key.secret}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      json: (await response.json()) as {
        error: { code: string; message: string };
        hits: { id: string }[];
        documents?: { id: string }[];
      } | null,
    };
  };
}

test("a request cannot set access on a filter term", async (t) => {
  const post = await serve(t);
  const filter = [{ field: "kind", op: "=", value: "visible", access: true }];
  for (const [path, body] of [
    ["/v1/indexes/one/find", { filter }],
    ["/v1/indexes/one/list", { filter }],
    ["/v1/indexes/one/get", { id: "visible", filter }],
  ] as const) {
    const answer = await post(path, body);
    assert.equal(answer.status, 400, path);
    assert.equal(answer.json?.error.code, "invalid_input", path);
    assert.match(answer.json?.error.message, /"access"/, path);
  }
});

test("a base filter with != hides a document that lacks the field", async (t) => {
  const post = await serve(t);
  const listed = await post("/v1/indexes/one/list", {});
  assert.deepEqual(listed.json?.documents?.map((d: { id: string }) => d.id) ?? [], ["visible"]);
  const found = await post("/v1/indexes/one/find", {});
  assert.deepEqual(
    found.json?.hits.map((h: { id: string }) => h.id),
    ["visible"],
  );
  const got = await post("/v1/indexes/one/get", { id: "missing" });
  assert.equal(got.status, 200);
  assert.equal(got.json, null);
});
