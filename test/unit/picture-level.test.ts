import assert from "node:assert/strict";
import { test } from "node:test";
import { withDeadline } from "../../src/deadline.ts";
import { rankAcross } from "../../src/find.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { matchProbability, mixByScores, type MixList } from "../../src/mix.ts";
import { MODEL_MANIFEST } from "../../src/model-manifest.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Row } from "../../src/store.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const match = MODEL_MANIFEST.match!;

test("only the excess over the model's ordinary level shifts the midpoint", () => {
  assert.equal(match.level, 0.05);
  for (const level of [undefined, 0.03, 0.05])
    assert.equal(matchProbability(0.135, match, level), 0.6772499447530088);
  assert.equal(matchProbability(0.135, match, 0.1), 0.11149501683472586);
  assert.equal(matchProbability(0.16, match, 0.1), 0.6772499447530088);
  assert.equal(matchProbability(0.185, match, 0.04), 0.9982986107405977);
  assert.equal(matchProbability(0.135, { ...match, level: undefined }, 0.1), 0.6772499447530088);
});

test("the collection level shifts weight from pictures to text without reordering pictures", () => {
  const passages = (scores: Record<string, number>) =>
    Object.entries(scores).map(([document, score]) => ({ document, key: document, score }));
  const text: MixList = { kind: "text", passages: passages({ note: 0.6, other: 0.45, far: 0.3 }) };
  const pictures: MixList = {
    kind: "pictures",
    match,
    passages: passages({ shot1: 0.135, shot2: 0.13, icon: 0.09 }),
  };
  const scores = (...lists: MixList[]) =>
    mixByScores(lists, [])
      .filter((h) => h.score > 0)
      .map((h) => [h.document, Number(h.score.toFixed(6))]);
  assert.deepEqual(scores(text, pictures), [
    ["shot1", 0.67725],
    ["shot2", 0.602],
    ["note", 0.32275],
    ["other", 0.161375],
  ]);
  pictures.level = 0.1;
  assert.deepEqual(scores(text, pictures), [
    ["note", 0.888505],
    ["other", 0.444252],
    ["shot1", 0.111495],
    ["shot2", 0.099107],
  ]);
  assert.deepEqual(scores(pictures), [
    ["shot1", 1],
    ["shot2", 0.888889],
  ]);
});

class Visual extends ScriptedEmbedder {
  override readonly match = match;
}

const space = new Visual(2, { inputs: ["image", "video", "text"] });
const row = (key: string, viewKind: Row["viewKind"], x: number, tree = "one"): Row => ({
  key,
  tree,
  id: key,
  uri: key,
  path: key,
  view: key,
  viewKind,
  sha256: key,
  fields: {},
  vectors: { [space.id]: Float32Array.of(x, Math.sqrt(1 - x * x)) },
});

for (const kind of ["memory", "disk"]) {
  test(`${kind} samples images and frames across the collection before filters and refreshes on write`, async (t) => {
    const dir = await tempDir("picture-level");
    const store =
      kind === "disk"
        ? await LanceStore.open(dir, { embedders: [space], fields: {} })
        : new MemoryStore();
    t.after(async () => {
      if (store instanceof LanceStore) store.close();
      await cleanup(dir);
    });
    await store.upsert([
      row("shot", "image", 0.135),
      row("frame", "video", 0.065),
      row("note", "text", 0.6),
      row("outside", "image", 1, "two"),
    ]);
    const search = () =>
      rankAcross(
        [
          {
            store,
            tree: "one",
            filter: [
              { field: "tree", op: "=", value: "one" },
              { field: "id", op: "in", value: ["shot", "note"] },
            ],
          },
        ],
        { limit: 2 },
        { words: { [space.id]: Float32Array.of(1, 0) } },
        {},
        [space],
      );
    const sample = () => store.pictureSample(space.id, "one");
    const [first, second] = await Promise.all([sample(), sample()]);
    assert.equal(first.length, 2);
    assert.equal(first, second);
    const hits = await search();
    assert.equal(hits[0]?.row.id, "note");
    assert.equal(hits[0]?.score.toFixed(4), "0.8885");
    assert.equal(await sample(), first);
    await store.upsert([row("frame", "video", -0.1)]);
    assert.equal((await search())[0]?.row.id, "shot");
    await store.remove(["frame"]);
    assert.equal((await sample()).length, 1);
    await store.upsert(Array.from({ length: 64 }, (_, i) => row("extra" + i, "image", i / 64)));
    const many = await sample();
    assert.equal(many.length, 32);
    assert.ok(many.some((v) => v[0]! > 0.75));
    assert.ok(many.some((v) => v[0]! < 0.25));
  });
}

test("aborting the first search leaves the shared disk sample available to another search", async (t) => {
  const dir = await tempDir("picture-level");
  const store = await LanceStore.open(dir, { embedders: [space], fields: {} });
  t.after(async () => {
    store.close();
    await cleanup(dir);
  });
  await store.upsert([row("shot", "image", 1)]);
  const table = (await store["table"](store.layout.rowsName, "read"))!;
  const { samples } = await store["forVersion"](table);
  const started = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  const read = store["readPictures"].bind(store);
  store["readPictures"] = async (...args) => {
    started.resolve();
    await joined.promise;
    return read(...args);
  };
  const controller = new AbortController();
  const get = samples.get.bind(samples);
  samples.get = (key) => {
    const pending = get(key);
    if (pending) {
      controller.abort();
      joined.resolve();
    }
    return pending;
  };
  const sample = () => store.pictureSample(space.id, "one");
  const first = withDeadline({ signal: controller.signal }, sample);
  await started.promise;
  const second = sample();
  await assert.rejects(first, { code: "deadline_exceeded" });
  assert.deepEqual(await second, [Float32Array.of(1, 0)]);
  assert.equal(await sample(), await second);
});
