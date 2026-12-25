/** A program that loads one long note with the model at a URL: `hosted-job <dir> <url> <markdown>`. */
import { LocalIndex } from "../../src/local.ts";
import { workersAiEmbedder } from "./workers-ai.ts";

const [dir, url, markdown] = process.argv.slice(2) as [string, string, string];
const index = await LocalIndex.open({ dir, embedder: workersAiEmbedder(url), fields: {} });
const jobs = await index.jobs();
const { job } = await jobs.submit({ documents: { id: "long", markdown } });
await jobs.wait(job);
