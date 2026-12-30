import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { LocalIndex } from "../../src/local.ts";
import { sourceDocument } from "../../src/portable.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex, type Source } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { picture, pictures } from "../helpers/pictures.ts";

async function local(t: TestContext) {
  const dir = await tempDir("keep-local");
  const index = await LocalIndex.open({ dir, embedder: new ScriptedEmbedder(), fields: {} });
  t.after(() => index.close());
  cleanupLast(t, dir);
  return index;
}

async function open(t: TestContext, route: string): Promise<Index> {
  if (route === "local") return local(t);
  if (route === "queue") {
    const index = await local(t);
    const jobs = await index.jobs();
    const queued: Index = index;
    queued.sync = (request) => jobs.sync(request);
    return queued;
  }
  const dir = await tempDir("keep-server");
  const server = await startServer({ store: { dir }, embedder: "scripted", keys });
  t.after(() => server.close());
  cleanupLast(t, dir);
  return new GroveIndexClient({
    url: server.url,
    key: bearer,
    ...(route === "base64" && {
      embedder: new ScriptedEmbedder(),
      spaces: [new ScriptedAudioEmbedder()],
    }),
  });
}

for (const route of ["local", "queue", "parts", "base64"]) {
  test(`a changed file keeps its indexed media via ${route}`, async (t) => {
    const index = await open(t, route);
    const dir = await tempDir("keep-source");
    cleanupLast(t, dir);
    const id = "photo";
    const file = join(dir, id);
    let version = "1";
    let replace = false;
    const source: Source = {
      list: async () => [{ id, path: id, uri: "urn:photo", version }],
      load: async () => {
        const bytes = await readFile(file);
        const sha256 = sha256Hex(bytes);
        if (replace) await writeFile(file, picture("green meadow"));
        return { bytes, views: [{ view: "", kind: "image", sha256, read: () => readFile(file) }] };
      },
    };
    await writeFile(file, picture("red lantern"));
    await syncSource(index, source);
    const before = await index.exampleVector({ id });
    assert.ok(before);
    version = "2";
    replace = true;
    await writeFile(file, picture("copper kettle"));
    const result = await syncSource(index, source);
    assert.deepEqual(
      result.unread?.map((u) => [u.id, u.code, u.again]),
      [[id, "decode_failed", true]],
    );
    assert.deepEqual(await index.exampleVector({ id }), before);
    replace = false;
    assert.equal((await syncSource(index, source)).written, 1);
    assert.notDeepEqual(await index.exampleVector({ id }), before);
  });
}

test("an empty keep listing preserves the document through sync and syncSource", async (t) => {
  const index = await local(t);
  const id = "photo";
  const original = { id, uri: "urn:original", version: "1", text: "red lantern" };
  await syncSource(index, {
    ...pictures({ photo: [picture("red lantern")] }),
    list: async () => [{ ...original, path: id }],
  });
  const request = { id, text: { limit: 100 } };
  const before = await index.get(request);
  assert.equal(before?.text?.content, original.text);
  const listed = { id, uri: "urn:replacement", version: "2", keep: true };
  assert.deepEqual((await index.sync({ documents: [listed] })).needed, []);
  assert.deepEqual(await index.get(request), before);
  const result = await syncSource(index, {
    list: async () => [{ ...listed, path: id }],
    load: async () => ({ bytes: new Uint8Array(), views: [] }),
  });
  assert.equal(result.written, 0);
  assert.deepEqual(await index.get(request), before);
});

test("listing fields cross both directions without private data or content", async (t) => {
  const index = await local(t);
  const fields = {
    id: "a",
    uri: "urn:a",
    version: "1",
    text: "",
    textInViews: false,
    passageTitle: "",
    fields: {},
    sidecar: { flag: false },
    provenance: { via: "file" },
    keep: false,
  };
  const source = { ...fields, path: "private", metadata: { local: true } };
  const sync = index.sync.bind(index);
  index.sync = async (request) => {
    const listed = request.documents[0]!;
    if (!listed.content) assert.deepEqual(listed, fields);
    return sync(request);
  };
  await syncSource(index, {
    list: async () => [source],
    load: async () => ({ bytes: new Uint8Array(), views: [] }),
  });
  assert.deepEqual(sourceDocument({ ...fields, content: { sha256: "a", views: [] } }), {
    ...fields,
    path: fields.id,
  });
});
