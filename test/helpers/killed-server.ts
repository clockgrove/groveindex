/** Kills a running server while it writes, and checks after each restart that nothing it answered is lost. */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Expected, note, untilUnlocked, word } from "../../bench/container/expected.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer, configFile } from "./access.ts";
import { serveProcess } from "./serve.ts";
import { until } from "./until.ts";

const IDS = 8;
/** Calls back at each new file of the store whose path holds one of the watched names. */
export type Watch = (seen: (path: string) => void) => () => void;

/**
 * Kills a server at its first file of an index, and another at its first file of a deletion. With
 * `before` documents there already, that index is the first of their vectors.
 */
export async function killedAt(
  t: TestContext,
  flags: string[],
  env: NodeJS.ProcessEnv,
  watch: Watch,
  before = 0,
) {
  const expected = new Expected();
  const start = async () => {
    const server = await serveProcess(t, [...flags, "--collection", "a"], env);
    const remote = new GroveIndexClient({ url: server.url, collection: "a", key: bearer });
    await expected.check(remote);
    return { ...server, remote };
  };
  /**
   * Kills the server when a write makes a file under `folder`. The write can be answered by then:
   * a system can report a file late. When no file came, the next write gets its turn.
   */
  const during = async (
    folder: string,
    server: Awaited<ReturnType<typeof start>>,
    write: () => Promise<unknown>,
    prepare?: () => Promise<unknown>,
    /** How long the file may come after the answer. */
    laterMs = 0,
  ) => {
    let hit = false;
    for (let attempt = 0; attempt < 20 && !hit; attempt++) {
      await prepare?.();
      const stop = watch((path) => {
        if (hit || !path.includes(folder)) return;
        hit = true;
        server.child.kill("SIGKILL");
      });
      try {
        await write().catch((error) => {
          if (!hit) throw error;
        });
        for (const until = Date.now() + laterMs; !hit && Date.now() < until; ) await sleep(20);
      } finally {
        // A watcher that is left keeps the test's process from ending.
        stop();
      }
    }
    assert.ok(hit, `no kill fell while a write was under ${folder}`);
    await server.closed;
  };
  const ids = ["note-0", "note-1"];
  let version = 0;
  const put = (remote: GroveIndexClient) => {
    const next = ++version;
    return expected.write(ids, next, () =>
      untilUnlocked(() => remote.put(ids.map((id) => note(id, next)))),
    );
  };
  const first = await start();
  const there = Array.from({ length: before }, (_, i) => `there-${i}`);
  if (before)
    await expected.write(there, 1, () => first.remote.put(there.map((id) => note(id, 1))));
  // The server answers before it builds.
  await during("/_indices/", first, () => put(first.remote), undefined, 10_000);
  const second = await start();
  await during(
    "/_deletions/",
    second,
    () => expected.write(["note-0"], 0, () => second.remote.remove(["note-0"])),
    () => put(second.remote),
    2_000,
  );
  const third = await start();
  await expected.write(["note-0"], 0, () => untilUnlocked(() => third.remote.remove(["note-0"])));
  await expected.check(third.remote);
}

/**
 * Kills a server as soon as it has accepted a job, and the next one between two commits of it. The
 * third must end the job with every document, each once.
 */
export async function killedInJob(
  start: () => Promise<{ client: GroveIndexClient; kill: () => Promise<unknown> }>,
) {
  // Some steps of a job, so that much is left after its first commit.
  const documents = Array.from({ length: 300 }, (_, i) => note(`note-${i}`, 1));
  const first = await start();
  const { job } = await first.client.submit({ documents });
  await first.kill();

  const second = await start();
  // Where a save waits for a copy in a bucket, only what the copy has counts: the kill can take the disk.
  const begun = async () => (await second.client.job(job)).committed > 0;
  await until(begun, 120_000);
  await second.kill();

  const { client } = await start();
  // The kill fell inside the job: some of it was committed, and the rest was not.
  const { outcome, committed } = await client.job(job);
  assert.equal(outcome, "running");
  assert.ok(committed > 0 && committed < documents.length, `${committed} committed`);
  await until(async () => (await client.job(job)).outcome !== "running", 120_000);
  const done = await client.job(job);
  assert.deepEqual([done.outcome, done.committed], ["committed", documents.length]);
  const listed = (await client.list({ limit: 1000 })).documents.map(({ id }) => id);
  assert.deepEqual(listed.sort(), documents.map(({ id }) => id).sort());
  for (const id of ["note-0", "note-150", "note-299"]) {
    const { hits } = await client.find({ words: word(id, 1), mode: "keyword" });
    assert.deepEqual(
      hits.map((hit) => hit.id),
      [id],
    );
  }
}

export async function killedAgainAndAgain(
  t: TestContext,
  kills: number,
  [from, to]: [number, number],
  flags: string[],
  env: NodeJS.ProcessEnv,
) {
  const expected = new Expected();
  let version = 0;
  let answered = 0;
  let patching = false;
  let cut = 0;
  const config = await configFile({ fields: { group: "string" } });
  const settings = [...flags, "--collection", "a", "--config", config];
  for (let kill = 0; kill <= kills; kill++) {
    const { url, child, closed } = await serveProcess(t, settings, env);
    const remote = new GroveIndexClient({ url, collection: "a", key: bearer });
    await expected.check(remote);
    if (kill === kills) break;

    let stopped = false;
    const send = <T>(run: () => Promise<T>) => untilUnlocked(run, () => stopped);
    // The kill waits until this server writes, so that it falls in the work and not in a wait.
    const writing = Promise.withResolvers<void>();
    const work = (async () => {
      for (;;) {
        const v = ++version;
        const ids = [`note-${v % IDS}`, `note-${(v + 1) % IDS}`];
        await expected.write(ids, v, () => send(() => remote.put(ids.map((id) => note(id, v)))));
        writing.resolve();
        answered++;
        patching = true;
        await expected.patch(ids, v, (fields) => send(() => remote.patch(ids, fields)));
        patching = false;
        answered++;
        if (v % 3 === 0) {
          const id = `note-${(v + 2) % IDS}`;
          await expected.write([id], 0, () => send(() => remote.remove([id])));
          answered++;
        }
        if (v % 4 === 0) {
          const of = Array.from({ length: 3 }, (_, i) => `job-${v}-${i}`);
          for (const id of of) expected.asked.set(id, new Set([1]));
          const { job } = await send(() =>
            remote.submit({ documents: of.map((id) => note(id, 1)) }),
          );
          expected.jobs.set(job, of);
          answered++;
        }
      }
    })();
    // The kill ends the work with an error of its connection.
    const ended = work.catch((error) => {
      writing.resolve();
      if (!stopped) throw error;
    });
    await writing.promise;
    await sleep(randomInt(from, to));
    stopped = true;
    child.kill("SIGKILL");
    await closed;
    await ended;
    if (patching) cut++;
    patching = false;
  }
  assert.ok(answered >= kills);
  t.diagnostic(`${kills} kills, ${answered} answered writes, ${cut} patches cut short`);
}
