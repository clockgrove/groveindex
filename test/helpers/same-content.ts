/**
 * A program that saves one document on an index folder, for a test in which two save the same
 * content at once. `same-content <dir> <id>` says `made` once it has asked for the document's
 * vector, and goes on when it is sent a line: by then the other one has looked for it too.
 */
import { once } from "node:events";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

const [dir, id] = process.argv.slice(2);
const embedder = new ScriptedEmbedder();
const embedTexts = embedder.embedTexts.bind(embedder);
embedder.embedTexts = async (texts) => {
  process.stdout.write("made\n");
  await once(process.stdin, "data");
  process.stdin.destroy();
  return embedTexts(texts);
};
const store = await LanceStore.open(dir!, { embedders: [embedder], fields: {} });
const index = await LocalIndex.open({ store, embedder, fields: {}, dir: dir! });
await index.put({ id: id!, markdown: "a note about a lantern" });
await index.close();
