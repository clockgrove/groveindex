import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { LocalIndex } from "../../src/local.ts";
import { searchPublic } from "../../src/public/search.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function open(t: TestContext) {
  const dir = await tempDir("supplied-vectors");
  const index = await LocalIndex.open({ dir, fields: {}, embedder: new ScriptedEmbedder(2) });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return index;
}

const invalid = (error: unknown) =>
  error instanceof GroveIndexError && error.code === "invalid_input";
const bad = [[1e40, 1], [1, -1e40], [1], [NaN, 1], [1, Infinity], Array<number>(2)];

for (const target of ["text", "view"]) {
  it(`sync refuses invalid ${target} vectors before saving`, async (t) => {
    const index = await open(t);
    const sha256 = sha256Hex("doc");
    const save = (vector: number[]) =>
      index.sync({
        vectorsBy: [{ id: "scripted", revision: "1" }],
        documents: [
          {
            id: "doc",
            uri: "doc://doc",
            version: "1",
            text: "doc",
            content:
              target === "text"
                ? { sha256, views: [], textVectors: { scripted: vector } }
                : {
                    sha256,
                    views: [{ view: "v", kind: "image", sha256, vectors: { scripted: vector } }],
                  },
          },
        ],
      });
    for (const vector of bad) await assert.rejects(save(vector), invalid);
    assert.equal((await save([1, 0])).written, 1);
    if (target === "view") assert.deepEqual(await index.exampleVector({ id: "doc" }), [1, 0]);
  });
}

it("find refuses invalid vector examples", async (t) => {
  const index = await open(t);
  for (const vector of bad) await assert.rejects(index.find({ like: { vector } }), invalid);
});

it("exampleVector refuses overflow and allows Float32 rounding", async (t) => {
  const index = await open(t);
  for (const vector of bad) await assert.rejects(index.exampleVector({ vector }), invalid);
  const max = 3.4028234663852886e38;
  assert.deepEqual(await index.exampleVector({ vector: [max, 0.1] }), [max, Math.fround(0.1)]);
});

it("public search refuses invalid vector examples before contacting providers", async () => {
  const options = { providers: [], embedder: new ScriptedEmbedder(2) };
  for (const vector of bad) {
    await assert.rejects(searchPublic({ words: "doc", like: { vector } }, options), invalid);
  }
  await assert.rejects(
    searchPublic({ words: "doc", like: { vector: [1e40, 1] }, dryRun: true }, { providers: [] }),
    invalid,
  );
});
