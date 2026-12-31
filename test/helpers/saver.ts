/**
 * A program on an index folder, for tests that need a second one or kill one. Its lines on stdout
 * say what it has done. `saver <dir> open` opens the index and ends. `saver <dir> put <prefix>
 * <count> [<at>:<n>]` saves that many documents one by one, and at the commit of document n it
 * kills itself `before` or `after` the commit, or `hang`s in it with the step lock held.
 * `saver <dir> reset` saves a document, then is killed while a reset drops a table.
 * `saver <dir> job <at> [secret|patched|bytes]` queues a job of the documents `first` and `second` and is killed in its
 * step: after the `take`, in the `prepare` of the second document (the first took over two seconds
 * to embed), or `before` or `after` the commit. With a final argument the first input needs redaction.
 * `saver <dir> group <at>` saves the document `kept`, then the documents `g0`, `g1` and `g2` at
 * once, so that one commit carries the three, and is killed `before` that commit's write of the
 * table, `between` that write and the ledger's record, or `after` both and before any answer.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { MessageChannel } from "node:worker_threads";
import type { Connection } from "@lancedb/lancedb";
import { LanceStore } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

const [dir, action, prefix, count, stop] = process.argv.slice(2);
const say = (line: string) => process.stdout.write(`${line}\n`);
const embedder = new ScriptedEmbedder();
const fields: Record<string, "number"> = count === "patched" ? { size: "number" } : {};
const store = await LanceStore.open(dir!, { embedders: [embedder], fields });
const index = await LocalIndex.open({
  store,
  embedder,
  fields,
  dir: dir!,
  removeSecrets: action === "job" && !!count,
});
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
          // Keep the process alive with the lock held until the parent kills it.
          const { port1, port2 } = new MessageChannel();
          port2.ref();
          await new Promise((resolve) => port1.on("message", resolve));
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
    let elapsed = 0;
    (jobs as unknown as { now(): number }).now = () => elapsed;
    const embedTexts = embedder.embedTexts.bind(embedder);
    embedder.embedTexts = async (texts) => {
      if (texts.some((text) => text.includes("second"))) die();
      // Long enough that its vectors are written at once, not with the next documents'.
      if (texts.some((text) => text.includes("first"))) elapsed += 2100;
      return embedTexts(texts);
    };
  }
  const secret = "Deploy ghp_" + "aB2".repeat(12);
  const { job } = await jobs.submit({
    documents: [
      count === "bytes"
        ? { id: "first", bytes: Buffer.from(secret).toString("base64"), mediaType: "text/markdown" }
        : { id: "first", markdown: count ? secret : "the first note about a lantern" },
      { id: "second", markdown: "the second note about a lantern" },
    ],
  });
  if (count === "patched") await index.patch("first", { size: 1 });
  const commit = store.stamped.bind(store);
  if (at === "before" || at === "after")
    store.stamped = async (seqs, work) => {
      if (at === "before") die();
      await commit(seqs, work);
      die();
      return undefined as never;
    };
  await jobs.wait(job);
}
if (action === "group") {
  const at = prefix;
  const die = () => process.kill(process.pid, "SIGKILL");
  await index.put({ id: "kept", markdown: "kept is a note about a lantern" });
  say("saved kept");
  const saves = (await index.jobs()) as unknown as {
    waited: Set<number>;
    kept: Map<number, unknown>;
    commit(...args: unknown[]): Promise<void>;
  };
  // The three wait for the step lock, and none is committed before all are made.
  const lock = await store.hold();
  const hold = store.hold.bind(store);
  const puts = [0, 1, 2].map((i) =>
    index.put({ id: `g${i}`, markdown: `g${i} is a note about a lantern` }),
  );
  while (saves.waited.size < 3) await new Promise((made) => setTimeout(made, 5));
  store.hold = async (...args) => {
    while (saves.kept.size < 3) await new Promise((made) => setTimeout(made, 5));
    return hold(...args);
  };
  const write = store.stamped.bind(store);
  store.stamped = async (seqs, work) => {
    if (at === "before") die();
    const written = await write(seqs, work);
    if (at === "between") die();
    return written;
  };
  const commit = saves.commit.bind(saves);
  saves.commit = async (...args) => {
    await commit(...args);
    die();
  };
  await lock.release();
  await Promise.all(puts);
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
