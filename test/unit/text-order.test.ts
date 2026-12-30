import assert from "node:assert/strict";
import { test } from "node:test";
import { meets } from "../../src/edits.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { syncSource } from "../../src/sync-source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

test("text filters use code-point order in memory, in a folder and for queued edits", async () => {
  const fields = { label: "string" } as const;
  const documents = [
    { id: "fox", label: "🦊" },
    { id: "tilde", label: "～" },
  ].map(({ id, label }) => ({
    id,
    uri: id,
    path: id,
    version: "1",
    fields: { label },
    sidecar: { tag: label },
  }));
  const cases = [
    ["=", "🦊", ["fox"]],
    ["!=", "🦊", ["tilde"]],
    ["<", "🦊", ["tilde"]],
    [">", "🦊", []],
    ["=", "～", ["tilde"]],
    ["!=", "～", ["fox"]],
    ["<", "～", []],
    [">", "～", ["fox"]],
  ] as const;
  for (const [op, value, expected] of cases) {
    const terms = [{ field: "label", op, value }];
    const queued = documents.filter((doc) => meets(doc.fields, terms, fields));
    assert.deepEqual(
      queued.map((doc) => doc.id),
      expected,
      `queued label${op}${value}`,
    );
  }
  for (const memory of [true, false]) {
    const dir = await tempDir("text-order");
    const index = await LocalIndex.open({
      dir,
      fields,
      embedder: new ScriptedEmbedder(),
      ...(memory && { store: { memory: true } }),
    });
    try {
      await syncSource(index, {
        async list() {
          return documents;
        },
        async load(doc) {
          return { bytes: Buffer.from(doc.id), views: [] };
        },
      });
      for (const field of ["label", "tag"]) {
        for (const [op, value, expected] of cases) {
          const where = `${field}${op}${value}`;
          const { hits } = await index.find({ where });
          assert.deepEqual(
            hits.map((hit) => hit.id),
            expected,
            `${memory ? "memory" : "folder"} ${where}`,
          );
        }
      }
    } finally {
      await index.close();
      await cleanup(dir);
    }
  }
});
