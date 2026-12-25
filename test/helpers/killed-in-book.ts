/**
 * A program that is killed in a job of one long document, just before its first write of the vector
 * cache. `killed-in-book <dir>` says each text it has embedded by then, one on a line. By its clock
 * each call of the embedder takes 1,990 ms.
 */
import { writeSync } from "node:fs";
import type { Queued } from "../../src/contract/jobs.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { book } from "./book.ts";

const dir = process.argv[2]!;
const embedder = new ScriptedEmbedder();
const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
const index = await LocalIndex.open({ store, embedder, fields: {}, dir });
const jobs = await index.jobs();
let clock = 0;
(jobs as unknown as { now(): number }).now = () => clock;
const embedTexts = embedder.embedTexts.bind(embedder);
embedder.embedTexts = async (texts) => {
  clock += 1_990;
  writeSync(1, texts.map((text) => `${text}\n`).join(""));
  return embedTexts(texts);
};
store.cacheTogether = async () => {
  process.kill(process.pid, "SIGKILL");
};
const { job } = (await jobs.sync({ documents: [book(40)] })) as Queued;
await jobs.wait(job);
