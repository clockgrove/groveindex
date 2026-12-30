import assert from "node:assert/strict";
import { it } from "node:test";
import { PNG } from "pngjs";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { TEXT_KINDS } from "../../src/portable.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import type { FilterTerm } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

it("pages stored documents and resolves examples and outliers only among matching rows", async (t) => {
  const dir = await tempDir("access");
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { groupName: "string" },
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  function image(id: string) {
    const png = new PNG({ width: 1, height: 1 });
    png.data.set([id.charCodeAt(0), 0, 0, 255]);
    return PNG.sync.write(png);
  }
  await index.put(
    ["c", "a", "b", "d"].map((id) => ({
      id,
      uri: "urn:" + id,
      bytes: image(id).toString("base64"),
      mediaType: "image/png",
      fields: { ...(id !== "d" && { groupName: id === "b" ? "hidden" : "shown" }) },
    })),
  );
  const filter: FilterTerm[] = [{ field: "groupName", op: "!=", value: "hidden", access: true }];
  const page = await index.list({ filter, limit: 1 });
  assert.deepEqual(page, {
    documents: [{ id: "a", uri: "urn:a", fields: { groupName: "shown" } }],
    nextOffset: 1,
  });
  assert.deepEqual(await index.list({ filter, offset: page.nextOffset }), {
    documents: [{ id: "c", uri: "urn:c", fields: { groupName: "shown" } }],
  });
  assert.deepEqual(await index.get({ filter, id: "a" }), page.documents[0]);
  assert.equal(await index.get({ filter, id: "b" }), null);
  assert.equal(await index.get({ filter, id: "d" }), null);
  assert.deepEqual(await index.outliers({ ids: ["a", "b", "d"], filter }), {
    members: 1,
    ranking: [],
  });
  const hash = (id: string) => sha256Hex(image(id));
  assert.equal(await index.hasMedia({ sha256: hash("b"), filter }), false);
  assert.equal(await index.hasMedia({ sha256: hash("a"), filter }), true);
  for (const like of [{ id: "b" }, { uri: "urn:b" }, { sha256: hash("b") }]) {
    await assert.rejects(index.find({ filter, like }), { code: "invalid_input" });
  }
  assert.equal((await index.find({ filter, like: { sha256: hash("a") } })).hits.length, 2);
  await assert.rejects(index.list({ where: "missing=value" }), { code: "invalid_input" });
});

it("returns typed sidecar fields with declared fields in get and list", async (t) => {
  const dir = await tempDir("stored-sidecars");
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: { name: "string" },
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const id = "one";
  const fields = { name: "first" };
  const sidecar = { active: false, tempo: 110 };
  await index.sync({
    documents: [
      { id, uri: id, version: "1", fields, sidecar, content: { sha256: sha256Hex(id), views: [] } },
    ],
  });
  const stored = { id, uri: id, fields: { ...fields, ...sidecar } };
  assert.deepEqual(await index.get({ id }), stored);
  assert.deepEqual(await index.list(), { documents: [stored] });
});

it("never returns the text of a version the caller may not read, saved during its search", async (t) => {
  const dir = await tempDir("access-race");
  const store = await LanceStore.open(dir, {
    embedders: [new ScriptedEmbedder()],
    fields: { group: "string", since: "version" },
  });
  const index = await LocalIndex.open({
    dir,
    store,
    embedder: new ScriptedEmbedder(),
    fields: { group: "string", since: "version" },
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  const shown = { id: "memo", markdown: "public lantern", fields: { group: "a", since: "1" } };
  const hidden = { id: "memo", markdown: "PRIVATE lantern", fields: { group: "b", since: "10" } };
  const query = store.query.bind(store);
  for (const filter of [
    [{ field: "group", op: "=", value: "a", access: true }],
    [{ field: "group", op: "=", value: "a" }],
    [{ field: "since", op: "<", value: "9", access: true }],
  ] as FilterTerm[][])
    for (const read of [
      () => index.find({ words: "lantern", mode: "keyword", filter, context: 1000 }),
      () => index.find({ words: "lantern", mode: "keyword", filter, include: ["documentText"] }),
      () => index.get({ id: "memo", filter, text: {} }),
    ]) {
      await index.put(shown);
      assert.match(JSON.stringify(await read()), /public lantern/);
      let replaced = false;
      store.query = async (q) => {
        // The read of the document's whole text, after it was found.
        if (!replaced && q.kinds?.join() === TEXT_KINDS.join() && !q.vector && !q.text) {
          replaced = true;
          await index.put(hidden);
        }
        return query(q);
      };
      const answer = JSON.stringify(await read());
      store.query = query;
      assert.ok(replaced);
      assert.doesNotMatch(answer, /PRIVATE/);
    }
});
