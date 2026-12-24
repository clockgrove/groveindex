/**
 * A program on an index folder, for tests that need a second one or kill one. Its lines on stdout
 * say what it has done. `saver <dir> open` opens the index and ends. `saver <dir> put <prefix>
 * <count> [<at>:<n>]` saves that many documents one by one, and at the commit of document n it
 * kills itself `before` or `after` the commit, or `hang`s in it with the step lock held.
 * `saver <dir> reset` saves a document, then is killed while a reset drops a table.
 * `saver <dir> job <at>` queues a job of the documents `first` and `second` and is killed in its
 * step: after the `take`, in the `prepare` of the second document, or `before` or `after` the
 * commit.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Connection } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

const [dir, action, prefix, count, stop] = process.argv.slice(2);
const say = (line: string) => process.stdout.write(`${line}\n`);
const embedder = new ScriptedEmbedder();
const store = await LanceStore.open(dir!, { embedders: [embedder], fields: {} });
const index = await LocalIndex.open({ store, embedder, fields: {}, dir: dir! });
await index.status();
if (action === "put") {
  const [at, n] = stop?.split(":") ?? [];
  // A step's one commit of the index.
  const commit = store.stamped.bind(store);
  for (let i = 0; i < Number(count); i++) {
    if (at && i === Number(n))
      store.stamped = async (seqs, work) => {
        if (at === "before") process.kill(process.pid, "SIGKILL");
        if (at === "hang") {
          say("committing");
          await new Promise(() => setInterval(() => undefined, 1000));
        }
        await commit(seqs, work);
        process.kill(process.pid, "SIGKILL");
        return undefined as never;
      };
    const id = `${prefix}${i}`;
    await index.put({ id, markdown: `${id} is a note about a lantern` });
    say(`saved ${id}`);
  }
}
if (action === "job") {
  const at = prefix;
  const die = () => process.kill(process.pid, "SIGKILL");
  const jobs = await index.jobs();
  if (at === "take") {
    // biome-ignore lint/suspicious/noExplicitAny: `take` is private.
    const saves = jobs as any;
    const take = saves.take.bind(saves);
    saves.take = async (...args: unknown[]) => {
      await take(...args);
      die();
    };
  }
  if (at === "prepare") {
    const embedTexts = embedder.embedTexts.bind(embedder);
    embedder.embedTexts = async (texts) => {
      if (texts.some((text) => text.includes("second"))) die();
      return embedTexts(texts);
    };
  }
  const commit = store.stamped.bind(store);
  if (at === "before" || at === "after")
    store.stamped = async (seqs, work) => {
      if (at === "before") die();
      await commit(seqs, work);
      die();
      return undefined as never;
    };
  const { job } = await jobs.submit({
    documents: ["first", "second"].map((id) => ({
      id,
      markdown: `the ${id} note about a lantern`,
    })),
  });
  await jobs.wait(job);
}
if (action === "reset") {
  await index.put({ id: "old", markdown: "an old note about a lantern" });
  // Killed in the drop of a table, with its versions gone and its data files left.
  const db = await (store as unknown as { connection(): Promise<Connection> }).connection();
  db.dropTable = async (name) => {
    await rm(join(dir!, `${name}.lance`, "_versions"), { recursive: true });
    process.kill(process.pid, "SIGKILL");
  };
  await store.reset({ keepVectors: false });
}
await index.close();
say("closed");
