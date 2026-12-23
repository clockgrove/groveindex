/**
 * Times writes to an object store as a caller waits for them, with the scripted embedder: a load of
 * short notes in one call, then notes put one by one, one replaced and one removed.
 *
 * `node bench/write-time.ts [documents]`, 200 when absent. The bucket comes from the variables of
 * `bench/remote.ts`. What it writes stays under the prefix.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openIndex, ScriptedEmbedder } from "../src/index.ts";
import { freshPrefix, storeSpec, targetFromEnv } from "./remote.ts";

const documents = Number(process.argv[2] ?? 200);
const target = targetFromEnv(process.env);
const dir = await mkdtemp(join(tmpdir(), "write-time-"));
const index = await openIndex({
  backend: "local",
  dir,
  fields: {},
  store: storeSpec(target, `${target.prefix ?? freshPrefix()}/writes`),
  embedder: new ScriptedEmbedder(),
});

const timed = async (work: () => Promise<unknown>) => {
  const began = performance.now();
  await work();
  return Math.round(performance.now() - began);
};
const note = (id: string, about = "lantern") => ({
  id,
  markdown: `# ${id}\n\nA short note about ${about} ${id}.`,
});

try {
  const load = await timed(() =>
    index.put(Array.from({ length: documents }, (_, i) => note(`loaded-${i}`))),
  );
  console.log(`load of ${documents}: ${load} ms`);
  const puts: number[] = [];
  for (let i = 0; i < 20; i++) puts.push(await timed(() => index.put(note(`single-${i}`))));
  puts.sort((a, b) => a - b);
  console.log(`one put: median ${puts[10]} ms, longest ${puts.at(-1)} ms`);
  console.log(`one replaced: ${await timed(() => index.put(note("single-3", "candle")))} ms`);
  console.log(`one removed: ${await timed(() => index.remove(["single-3"]))} ms`);
} finally {
  await index.close();
  await rm(dir, { recursive: true });
}
