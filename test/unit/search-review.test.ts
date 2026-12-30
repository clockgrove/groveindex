import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import type { SyncDocument, SyncView } from "../../src/contract/sync.ts";
import { findAcross } from "../../src/find-across.ts";
import { toBase64 } from "../../src/portable.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const image = (caption: string): SyncView => ({
  view: "picture",
  sha256: sha256Hex(caption),
  image: toBase64(Buffer.from(caption)),
});

const doc = (id: string, text: string, ...views: SyncView[]): SyncDocument => ({
  id,
  uri: `doc://${id}`,
  version: "1",
  text,
  content: { sha256: sha256Hex(id), views },
});

async function open(t: TestContext, collection: string, documents: SyncDocument[], audio = false) {
  const dir = await tempDir("search");
  const embedder = new ScriptedEmbedder();
  const index = await LocalIndex.open({
    dir,
    collection,
    embedder,
    fields: {},
    spaces: audio ? [new ScriptedAudioEmbedder()] : [],
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  await index.sync({ documents, vectorsBy: [{ id: embedder.id, revision: embedder.revision }] });
  return index;
}

it("keeps the original index tie order for a two-space example", async (t) => {
  const pair = (id: string, word: string) =>
    doc(id, word, image(word), {
      view: "clip",
      kind: "audio",
      sha256: sha256Hex(word),
      audio: toBase64(Buffer.from(word)),
    });
  const a = await open(t, "a", [pair("a", "lantern"), pair("z", "oak")], true);
  const b = await open(t, "b", [], true);
  const query = { words: "lantern", like: { id: "z" } };
  const own = await a.find(query);
  assert.deepEqual(
    own.hits.map((h) => h.id),
    ["a", "z"],
  );
  assert.equal(own.hits[0]?.score, own.hits[1]?.score);
  assert.deepEqual(
    (await findAcross([a, b], query)).hits.map((h) => h.id),
    ["a", "z"],
  );
});

it("uses the original candidate limit when only one index has hits", async (t) => {
  const documents = Array.from({ length: 101 }, (_, i) => {
    const id = String(i).padStart(3, "0");
    const vector = Array(768).fill(0);
    vector[0] = Math.cos((i * Math.PI) / 100);
    vector[1] = Math.sin((i * Math.PI) / 100);
    return doc(id, id, { ...image(id), vectors: { scripted: vector } });
  });
  const a = await open(t, "a", documents);
  const b = await open(t, "b", []);
  const query = { like: [{ id: "000" }, { id: "100" }], limit: 2 };
  assert.deepEqual(
    (await a.find(query)).hits.map((h) => h.id),
    ["001", "099"],
  );
  assert.deepEqual(
    (await findAcross([a, b], query)).hits.map((h) => h.id),
    ["001", "099"],
  );
});

it("counts an empty example list in outer fusion", async (t) => {
  const a = await open(t, "a", [doc("a", "lantern")]);
  const b = await open(t, "b", [doc("b", "lantern")]);
  const query = { words: "lantern", like: { image: image("oak").image as string } };
  assert.equal((await a.find(query)).hits[0]?.score, 1 / 61);
  assert.equal((await findAcross([a, b], query)).hits[0]?.score, 1 / 61);
});

it("keeps reciprocal scores for one merged ranking", async (t) => {
  const a = await open(t, "a", [doc("a", "oak", image("oak"))]);
  const b = await open(t, "b", []);
  const query = { like: { id: "a" } };
  assert.equal((await findAcross([a, b], query)).hits[0]?.score, 1 / 61);
});

it("preserves the literal page when the example ranks its image first", async (t) => {
  const near = doc("a", "lantern hanging in a forest beside a quiet lake", image("lantern"));
  const [vector] = await new ScriptedEmbedder().embedTexts(["lantern"]);
  assert.ok(near.content && vector);
  near.content.textVectors = { scripted: Array.from(vector) };
  const text = "a glowing lantern";
  const match = doc("z", "oak", image("oak"), {
    view: "page",
    kind: "text",
    text,
    sha256: sha256Hex(text),
    anchor: { page: 3 },
  });
  const a = await open(t, "a", [near, match]);
  const result = await a.find({ words: "lantern", like: { id: "z" } });
  const hit = result.hits.find((h) => h.id === "z");
  assert.deepEqual(
    hit?.signals.map((s) => s.rank),
    [2, 2, 1, 1],
  );
  assert.deepEqual([hit?.view, hit?.anchor], ["page", { page: 3 }]);
});
