/**
 * A word that appears only in a document's description (its text) is found by words once the text
 * is written, and an index rebuilt from scratch answers the same.
 */
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import type { SearchIndex } from "../../src/find.ts";
import { cleanup, openProject, projectRoot, tempDir } from "../helpers/fixture.ts";

const WORD = "whistling";
let root: string;
let dir: string;
let index: SearchIndex;
before(async () => {
  root = await projectRoot({
    "pick/kettle.png": { caption: "steel kettle on a stove", card: { title: "Kettle" } },
    "pick/lantern.png": { caption: "red lantern", card: { title: "Lantern", text: "A lantern." } },
    "pick/bridge.png": { caption: "stone bridge", card: { title: "Bridge", text: "A bridge." } },
  });
  dir = await tempDir("store");
  index = await openProject({ root, dir });
});
after(async () => {
  await index.close();
  await cleanup(root, dir);
});

it("a word only in a document's description is found by words, and a rebuilt index matches", async () => {
  await writeFile(
    join(root, "pick/kettle.card.json"),
    JSON.stringify({ title: "Kettle", text: `A steel kettle ${WORD} on the stove.` }),
  );

  const found = (await index.find({ words: WORD })).hits;
  assert.equal(found[0]?.id, "pick/kettle");
  assert.match(String(found[0]?.text), new RegExp(WORD));

  await index.index({ rebuild: true });
  const again = (await index.find({ words: WORD })).hits;
  assert.deepEqual(
    again.map((h) => [h.id, h.score]),
    found.map((h) => [h.id, h.score]),
  );
});
