import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { findAcross } from "../src/find-across.ts";
import { LocalIndex } from "../src/local.ts";
import { toBase64 } from "../src/portable.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { sha256Hex } from "../src/source.ts";
import { syncSource } from "../src/sync-source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const bytes = Buffer.from("a lighthouse at dusk");
const like = { image: toBase64(bytes) };

async function open(t: TestContext, withFreeSpace: boolean) {
  const indexes: LocalIndex[] = [];
  for (const collection of ["a", "b"]) {
    const dir = await tempDir("examples");
    const free = new ScriptedEmbedder(32);
    const index = await LocalIndex.open({
      collection,
      dir,
      fields: {},
      embedder: new ScriptedEmbedder(32, { paid: true }),
      spaces: withFreeSpace ? [Object.assign(free, { id: "free" })] : [],
    });
    t.after(async () => {
      await index.close();
      await cleanup(dir);
    });
    indexes.push(index);
  }
  return indexes;
}

test("findAcross reports a skipped paid picture space once, as find does", async (t) => {
  const indexes = await open(t, true);
  const query = { like: [like, like] };
  const single = await indexes[0]!.find(query);
  assert.deepEqual(single.spacesLeftOut, [
    { space: "scripted", input: "example", reason: "not_asked" },
  ]);
  assert.deepEqual((await findAcross(indexes, query)).spacesLeftOut, single.spacesLeftOut);
  assert.equal((await findAcross(indexes, { like, embedQuery: true })).spacesLeftOut, undefined);

  await syncSource(indexes[1]!, {
    async list() {
      return [{ id: "light", uri: "doc://light", path: "light.png", version: "1", fields: {} }];
    },
    async load() {
      return { bytes, views: [{ view: "", image: bytes }] };
    },
  });
  const stored = await findAcross(indexes, { like });
  assert.equal(stored.hits[0]?.id, "light");
  assert.equal(stored.spacesLeftOut, undefined);
});

test("findAcross explains an unusable picture without returning its bytes", async (t) => {
  const indexes = await open(t, false);
  const check = (error: unknown) => {
    assert.ok(error instanceof GroveIndexError);
    assert.equal(error.code, "invalid_input");
    assert.equal(
      error.message,
      "This image is not in the index, and a paid embedder embeds nothing for a query.",
    );
    assert.deepEqual(error.details, { sha256: sha256Hex(bytes), reason: "not_indexed" });
    assert.ok(!JSON.stringify(error).includes(like.image));
    return true;
  };
  await assert.rejects(indexes[0]!.find({ like }), check);
  await assert.rejects(findAcross(indexes, { like }), check);
});
