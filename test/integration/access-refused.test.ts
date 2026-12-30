import assert from "node:assert/strict";
import { test } from "node:test";
import { createKey, startServer } from "../../src/index.ts";
import { LocalIndex } from "../../src/local.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { CountingEmbedder, FIELDS } from "../helpers/source.ts";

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
  const full = createKey({ scope: "write", label: "full" });
  const server = await startServer({ indexes: [index], keys: [key.entry, full.entry] });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return async (path: string, body: unknown, as: "filtered" | "full" = "filtered") => {
    const response = await fetch(server.url + path, {
      method: "POST",
      headers: {
        authorization: `Bearer ${{ filtered: key, full }[as].secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      json: (await response.json()) as {
        error: { code: string; message: string; hint?: string };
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
    ["/v1/collections/one/find", { filter }],
    ["/v1/collections/one/list", { filter }],
    ["/v1/collections/one/get", { id: "visible", filter }],
  ] as const) {
    const answer = await post(path, body);
    assert.equal(answer.status, 400, path);
    assert.equal(answer.json?.error.code, "invalid_input", path);
    assert.match(answer.json?.error.message, /"access"/, path);
  }
});

test("a base filter with != hides a document that lacks the field", async (t) => {
  const post = await serve(t);
  const listed = await post("/v1/collections/one/list", {});
  assert.deepEqual(listed.json?.documents?.map((d: { id: string }) => d.id) ?? [], ["visible"]);
  const found = await post("/v1/collections/one/find", {});
  assert.deepEqual(
    found.json?.hits.map((h: { id: string }) => h.id),
    ["visible"],
  );
  const got = await post("/v1/collections/one/get", { id: "missing" });
  assert.equal(got.status, 200);
  assert.equal(got.json, null);
});

test("a server orders no document by its uri or path", async (t) => {
  const post = await serve(t);
  const ordered = [
    { filter: [{ field: "uri", op: ">", value: "u" }] },
    { filter: [{ field: "path", op: "<", value: "u" }] },
    { where: "uri > u" },
    { where: ["kind=visible", " path<u"] },
  ];
  for (const body of ordered) {
    for (const op of ["find", "list"])
      for (const as of ["filtered", "full"] as const)
        assert.equal((await post(`/v1/collections/one/${op}`, body, as)).status, 400);
    if ("filter" in body) {
      const answer = await post("/v1/collections/one/remove", body, "full");
      assert.match(answer.json!.error.message, /only with = and !=/);
    }
  }
  const same = await post("/v1/collections/one/list", { where: "uri=urn:visible" });
  assert.deepEqual(
    same.json?.documents?.map(({ id }) => id),
    ["visible"],
  );
});

test("an error names the fields only to a key that may ask for them", async (t) => {
  const post = await serve(t);
  for (const body of [{ where: "nope=1" }, { filter: [{ field: "nope", op: "=", value: "1" }] }]) {
    const [limited, full] = await Promise.all(
      (["filtered", "full"] as const).map((as) => post("/v1/collections/one/find", body, as)),
    );
    assert.equal(limited!.json?.error.message, 'Unknown filter field "nope".');
    assert.equal(limited!.json?.error.hint, undefined);
    assert.match(full!.json!.error.hint!, /^Allowed fields: .*kind/);
  }
});

test("a key with a base filter takes back and patches nothing, queued or indexed", async (t) => {
  const post = await serve(t);
  const at = "/v1/collections/one";
  const documents = { id: "late", markdown: "words", fields: { kind: "visible" } };
  const { json } = await post(`${at}/put`, { documents, job: true }, "full");
  const { job } = json as unknown as { job: string };
  assert.equal((await post(`${at}/jobs/${job}/pause`, {}, "full")).status, 200);
  const filter = [{ field: "kind", op: "=", value: "visible" }];
  for (const [op, body] of [
    ["remove", { filter }],
    ["remove", { ids: ["late", "visible"] }],
    ["patch", { filter, fields: { kind: "hidden" } }],
  ] as const) {
    const { status, json } = await post(`${at}/${op}`, body);
    assert.deepEqual([status, json?.error.code], [403, "forbidden"], op);
  }
  const taken = await post(`${at}/remove`, { filter }, "full");
  assert.equal((taken.json as unknown as { queued: number }).queued, 1);
});
