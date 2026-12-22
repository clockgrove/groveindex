/** A server whose embedder takes a moment for each call, for tests that stop it partway. */
import { LocalIndex } from "../../src/local.ts";
import { startServer } from "../../src/server.ts";
import { CountingEmbedder } from "./source.ts";

const [dir, keys] = process.argv.slice(2) as [string, string];
class SlowEmbedder extends CountingEmbedder {
  override async embedTexts(texts: string[]) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    return super.embedTexts(texts);
  }
}
const index = await LocalIndex.open({ dir, embedder: new SlowEmbedder(), fields: {} });
const { url } = await startServer({ indexes: [index], keys: JSON.parse(keys), jobClaimMs: 1500 });
console.log(url);
