// Hand-run with node scripts/measure-patches.ts [documents] [minutes]: it changes a field of 1% of
// the documents a minute in a folder under the system's temporary one, and times each change to its
// answer and to the first search that finds it, as bench/container does on a deployed server.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changing } from "../bench/container/proof.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";

const [documents = 10_000, minutes = 1] = process.argv.slice(2).map(Number);
const root = await mkdtemp(join(tmpdir(), "measure-patches-"));
const index = await LocalIndex.open({
  dir: join(root, "index"),
  fields: { part: "string" },
  // A patch embeds nothing, so vectors of hashed words, 768 numbers each, measure the same.
  embedder: new ScriptedEmbedder(),
});
try {
  const ids = Array.from({ length: documents }, (_, n) => `note-${n}`);
  // Three passages a document.
  const passage = (n: number, part: number) =>
    `# Part ${part} of ${n}\n\n${Array.from({ length: 60 }, (_, i) => `word${(n * 7 + part * 31 + i * i) % 5000}`).join(" ")}.`;
  for (let from = 0; from < documents; from += 500)
    await index.put(
      ids.slice(from, from + 500).map((id, i) => ({
        id,
        markdown: [1, 2, 3].map((part) => passage(from + i, part)).join("\n\n"),
        fields: { part: "old" },
      })),
    );
  console.log(`${(await index.status()).documents} documents of three passages`);
  const { answered, visible } = await changing({ client: index }, ids, "part", minutes);
  const at = (times: number[], p: number) =>
    `${times.toSorted((a, b) => a - b)[Math.ceil((p / 100) * times.length) - 1]} ms`;
  console.log(`| ${visible.length} patches | Median | 95% within | Longest |`);
  console.log("| --- | ---: | ---: | ---: |");
  for (const [label, times] of Object.entries({ Answered: answered, Visible: visible }))
    console.log(`| ${label} | ${[50, 95, 100].map((p) => at(times, p)).join(" | ")} |`);
} finally {
  await index.close();
  await rm(root, { recursive: true, force: true });
}
