import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { RRF_K } from "../../src/find.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, type FixtureFile, projectRoot, tempDir } from "../helpers/fixture.ts";
import { FIELDS, withHead } from "../helpers/source.ts";

const file = (caption: string, title: string, text: string): FixtureFile => ({
  caption,
  card: { kind: "photo", title, text },
});

const FILES: Record<string, FixtureFile> = {
  "trees/oak.png": file("old oak tree in a green field", "Oak tree", "An old oak tree in a field."),
  "trees/oak-autumn.png": file(
    "old oak tree in a green field glowing at dusk",
    "Autumn oak",
    "An old oak tree in a field, glowing at dusk.",
  ),
  "trees/oak-storm.png": file(
    "old oak tree in a green field in a storm",
    "Storm oak",
    "An old oak tree in a field in a storm.",
  ),
  "lights/lantern-a.png": file(
    "glowing lantern by a door",
    "Glowing lantern",
    "A glowing lantern.",
  ),
  "lights/lantern-b.png": file(
    "glowing lantern on a small wooden porch",
    "Porch lantern",
    "A glowing lantern on a small wooden porch.",
  ),
  "lights/lantern-c.png": file(
    "glowing lantern carried through a long dark cave",
    "Cave lantern",
    "A glowing lantern carried through a long dark cave.",
  ),
  "lights/lantern-d.png": file(
    "glowing lantern floating on a river",
    "River lantern",
    "A glowing lantern on a river.",
  ),
  "misc/bridge.png": file("stone bridge over the river", "Stone bridge", "An old stone bridge."),
  "misc/crystal.png": file("blue crystal in a dark cave", "Crystal", "Blue crystals."),
};
const OAK = "trees/oak";
const NEAR = ["trees/oak-autumn"];

describe("two-level fusion in a single index", () => {
  const dirs: string[] = [];
  let index: LocalIndex;

  before(async () => {
    const root = await projectRoot(FILES);
    const dir = await tempDir("fusion-store");
    dirs.push(root, dir);
    index = await LocalIndex.open({
      dir,
      collection: "library",
      embedder: new ScriptedEmbedder(),
      fields: FIELDS,
    });
    await syncSource(index, withHead(root));
  });
  after(async () => {
    await index.close();
    await cleanup(...dirs);
  });

  const flat = (signals: { rank: number }[]) =>
    signals.reduce((sum, s) => sum + 1 / (RRF_K + s.rank), 0);

  it("ranks an example's near matches in the top three beside words", async () => {
    const limit = Object.keys(FILES).length;
    const { hits } = await index.find({ words: "glowing lantern", like: { id: OAK }, limit });
    const top = hits.slice(0, 3).map((h) => h.id);
    // The words' first two and the example's near match. No two documents tie in a ranking but at 0:
    // equal cosines can differ in their last bit from one processor to another.
    assert.deepEqual(top, ["lights/lantern-a", "lights/lantern-d", "trees/oak-autumn"]);
    assert.equal(hits[3]?.id, OAK);

    for (const hit of hits) for (const s of hit.signals) assert.ok(s.rank >= 1);
    const lantern = hits.find((h) => h.id.startsWith("lights/lantern"));
    const kinds: string[] = lantern?.signals.map((s) => s.signal) ?? [];
    for (const k of ["words-image", "words-text", "words-fulltext"]) assert.ok(kinds.includes(k));
    const oak = hits.find((h) => h.id === NEAR[0]);
    assert.ok(oak?.signals.some((s) => s.signal === "example" && s.example === 0));
  });

  it("scores a words-only query by the mix of its signals, not by their ranks", async () => {
    const { hits } = await index.find({ words: "glowing lantern", limit: 5 });
    const [first] = hits;
    assert.ok(first);
    assert.ok(first.score > flat(first.signals) && first.score <= 1);
    assert.ok(hits.every((h, i) => i === 0 || h.score <= (hits[i - 1]?.score ?? 0)));
  });
});
