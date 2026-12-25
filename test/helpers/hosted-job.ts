/**
 * A program that loads one long note with the model at a URL: `hosted-job <dir> <url>`. It reads the
 * note from its input, as Windows takes no argument this long.
 */
import { text } from "node:stream/consumers";
import { LocalIndex } from "../../src/local.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

const [dir, url] = process.argv.slice(2) as [string, string];
const markdown = await text(process.stdin);
const index = await LocalIndex.open({ dir, embedder: workersAiEmbedder(url), fields: {} });
const jobs = await index.jobs();
const { job } = await jobs.submit({ documents: { id: "long", markdown } });
await jobs.wait(job);
