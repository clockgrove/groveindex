/** Kills a running server while it writes, and checks after each restart that nothing it answered is lost. */
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import type { TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Expected, note, untilUnlocked } from "../../bench/container/expected.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer, configFile } from "./access.ts";
import type { startConditionalS3 } from "./conditional-s3.ts";
import { serveProcess } from "./serve.ts";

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
   * Kills the server when a write makes a file under `folder`. The write can be answered by then: a
   * bucket's upkeep follows the answer, and a system can report a file late. When no file came, the
   * next write gets its turn.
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
      await write().catch((error) => {
        if (!hit) throw error;
      });
      for (const until = Date.now() + laterMs; !hit && Date.now() < until; ) await sleep(20);
      stop();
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
  // A bucket's server answers before it builds.
  await during("/_indices/", first, () => put(first.remote), undefined, 10_000);
  const second = await start();
  await during(
    "/_deletions/",
    second,
    () => expected.write(["note-0"], 0, () => second.remote.remove(["note-0"])),
    () => put(second.remote),
  );
  const third = await start();
  await expected.write(["note-0"], 0, () => untilUnlocked(() => third.remote.remove(["note-0"])));
  await expected.check(third.remote);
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

type S3 = Awaited<ReturnType<typeof startConditionalS3>>;
export const bucketServer = (s3: S3): [flags: string[], env: NodeJS.ProcessEnv] => [
  [
    ...["--store", `s3://${s3.bucket}/index`],
    ...["--store-endpoint", s3.endpoint, "--store-region", s3.region],
  ],
  {
    AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    AWS_SESSION_TOKEN: undefined,
  },
];
