import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { LocalIndex } from "../../src/local.ts";
import { queryText } from "../../src/portable.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
async function dir(name: string): Promise<string> {
  const d = await tempDir(name);
  dirs.push(d);
  return d;
}
after(() => cleanup(...dirs));

const embedderOf = (revision: string) =>
  Object.assign(new ScriptedEmbedder(), { revision }) as ScriptedEmbedder;

it("splits a query into its phrases and its other words", () => {
  assert.deepEqual(queryText('slow "guest wifi" at home'), {
    phrases: ["guest wifi"],
    words: "slow   at home",
  });
  assert.deepEqual(queryText("“guest wifi”"), { phrases: ["guest wifi"], words: "" });
  assert.deepEqual(queryText('5" screen'), { phrases: [], words: "5  screen" });
  assert.deepEqual(queryText('"" "!" ?'), { phrases: [], words: "" });
});

for (const kind of ["a folder", "memory"] as const) {
  describe(`words in quotes, in ${kind}`, () => {
    const open = async () => {
      const index = await LocalIndex.open({
        dir: await dir("phrases"),
        embedder: new ScriptedEmbedder(),
        fields: {},
        ...(kind === "memory" && { store: { memory: true } }),
      });
      await index.put([
        { id: "a", markdown: "The guest wifi password is on the fridge." },
        { id: "b", markdown: "Wifi for each guest is slow." },
        { id: "c", markdown: "Nothing here." },
      ]);
      return index;
    };
    it("match only as a phrase", async () => {
      const index = await open();
      try {
        const ids = async (words: string) =>
          (await index.find({ words, mode: "keyword" })).hits.map((h) => h.id).sort();
        assert.deepEqual(await ids("guest wifi"), ["a", "b"]);
        assert.deepEqual(await ids('"guest wifi"'), ["a"]);
        assert.deepEqual(await ids('"Guest WiFi" slow'), ["a"]);
        assert.deepEqual(await ids('"wifi guest"'), []);
        assert.deepEqual(await ids('"guest wifi" '.repeat(1000)), ["a"]);
        assert.deepEqual(await ids(`${'"guest wifi" '.repeat(1000)}"wifi guest"`), []);
      } finally {
        await index.close();
      }
    });

    it("never fail, however the query is punctuated", async () => {
      const index = await open();
      try {
        for (const words of [
          '"guest wifi',
          '""',
          '"',
          '"the"',
          "c++ (",
          "a AND NOT b*",
          "\\ ~ ^ : [",
          "?!",
        ])
          for (const mode of ["keyword", "hybrid"] as const) await index.find({ words, mode });
      } finally {
        await index.close();
      }
    });
  });
}

describe("find with an embedder the index was not built with", () => {
  const fields = {};
  it("says so in place of answering empty, for that collection alone", async () => {
    const at = join(await dir("changed"), "index");
    await mkdir(at);
    const open = (revision: string, collection?: string) =>
      LocalIndex.open({ dir: at, embedder: embedderOf(revision), fields, collection });
    const first = await open("1");
    await first.put({ id: "a", markdown: "A copper lantern." });
    await first.close();

    const changed = await open("2");
    await assert.rejects(changed.find({ words: "lantern" }), {
      code: "embedder_changed",
      hint: "Rebuild the index: `gidx index --rebuild`, or index({ rebuild: true }).",
    });
    await changed.close();

    const empty = await open("2", "other");
    assert.deepEqual((await empty.find({ words: "lantern" })).hits, []);
    await empty.close();
  });

  it("answers empty when its own documents simply do not match", async () => {
    const at = await dir("unchanged");
    const index = await LocalIndex.open({ dir: at, embedder: embedderOf("1"), fields });
    await index.put({ id: "a", markdown: "A copper lantern." });
    assert.deepEqual((await index.find({ words: "zebra", mode: "keyword" })).hits, []);
    await index.close();
  });
});
