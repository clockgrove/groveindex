/**
 * `never-ready <dir> <config>`: a server on an index folder whose embedder never loads. Its first
 * line is its address, and it logs a line for each step it takes.
 */
import { readFileSync } from "node:fs";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";

class NeverLoads extends ScriptedEmbedder {
  ready = () => false;
  warm = () => new Promise<void>(() => {});
}

const [dir, config] = process.argv.slice(2);
const { keys } = JSON.parse(readFileSync(config!, "utf8"));
const server = await startServer({
  store: { dir: dir! },
  embedder: new NeverLoads(),
  keys,
  log(line) {
    if (JSON.parse(line).event !== "started") console.log(line);
  },
});
void server.warm();
process.stdout.write(`${JSON.stringify({ url: server.url })}\n`);
