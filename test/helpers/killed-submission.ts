import { sha256Hex } from "../../src/source.ts";
import { writeSync } from "node:fs";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

const model = new ScriptedEmbedder();
const embed = model.embedTexts.bind(model);
let completed = 0;
model.embedTexts = async (texts) => {
  if (completed >= 48) process.kill(process.pid, "SIGKILL");
  const result = await embed(texts);
  writeSync(1, JSON.stringify(texts.map((t) => sha256Hex(t))) + "\n");
  completed += texts.length;
  return result;
};
const index = await LocalIndex.open({ dir: process.argv[2]!, fields: {}, embedder: model });
const markdown = Array.from(
  { length: 192 },
  (_, i) => `Passage ${i}: ${"quiet harbour ".repeat(60)}`,
).join("\n\n");
const { job } = await index.submit({ documents: { id: "book", markdown } });
writeSync(1, job + "\n");
await (await index.queue()).wait(job);
await index.close();
