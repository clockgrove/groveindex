import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { watch as watchFiles } from "node:fs";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Expected, note, untilUnlocked } from "../bench/container/expected.ts";
import { GroveIndexClient } from "../src/client.ts";
import type { LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer, configFile } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { serveProcess } from "./helpers/serve.ts";
import { until } from "./helpers/until.ts";

const IDS = 8;
const daily = !process.env.GROVEINDEX_TEST_PROOFS && "run daily; set GROVEINDEX_TEST_PROOFS=1";
/** Calls back at each new file of the store whose path holds one of the watched names. */
type Watch = (seen: (path: string) => void) => () => void;

/**
 * Kills a server at its first file of an index, and another at its first file of a deletion. With
 * `before` documents there already, that index is the first of their vectors.
 */
async function killedAt(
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

async function killedAgainAndAgain(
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
const bucketServer = (s3: S3): [flags: string[], env: NodeJS.ProcessEnv] => [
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

test("a killed server on a folder loses nothing it answered", { timeout: 600_000 }, async (t) => {
  const dir = await tempDir("killed");
  t.after(() => cleanup(dir));
  await killedAgainAndAgain(t, 12, [0, 1_500], ["--store", dir], {});
});

test("a killed server on a bucket loses nothing it answered", { timeout: 1_200_000 }, async (t) => {
  const [flags, env] = bucketServer(await startConditionalS3(t));
  await killedAgainAndAgain(t, 4, [0, 5_000], flags, env);
});

test("a server on a folder killed in an index build or a removal recovers", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("killed-at");
  t.after(() => cleanup(dir));
  await killedAt(t, ["--store", dir], {}, (seen) => {
    const watcher = watchFiles(dir, { recursive: true }, (_event, path) =>
      seen(`/${path?.replaceAll("\\", "/")}/`),
    );
    return () => watcher.close();
  });
});

test("a server on a bucket killed in an index build or a removal recovers", {
  timeout: 600_000,
}, async (t) => {
  // A note makes four rows, so the two after these 62 reach the 256 that get a vector index.
  for (const before of [0, 62]) {
    const s3 = await startConditionalS3(t);
    const watch: Watch = (seen) => {
      s3.onPut(seen);
      return () => s3.onPut(undefined);
    };
    await killedAt(t, ...bucketServer(s3), watch, before);
  }
});

for (const place of ["folder", "bucket"] as const)
  test(`a search in a ${place} always finds a document that is being replaced`, {
    timeout: 300_000,
  }, async (t) => {
    const dir = await tempDir("replaced");
    t.after(() => cleanup(dir));
    const bucket = place === "bucket" ? await startConditionalS3(t) : undefined;
    const index = await openIndex({
      backend: "local",
      dir,
      fields: {},
      embedder: new ScriptedEmbedder(),
      ...(bucket && {
        store: withServerHttp({
          uri: `s3://${bucket.bucket}/index`,
          options: { endpoint: bucket.endpoint, region: bucket.region },
          env: { KEY: bucket.credentials.accessKeyId, SECRET: bucket.credentials.secretAccessKey },
          credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
        }) as LocalIndexOptions["store"],
      }),
    });
    t.after(() => index.close());
    await index.put(note("note-0", 1));
    let writing = true;
    const writes = (async () => {
      for (let version = 2; version <= 10; version++) await index.put(note("note-0", version));
    })().finally(() => {
      writing = false;
    });
    let searches = 0;
    for (; writing; searches++) {
      const { hits } = await index.find({ words: "lantern", mode: "keyword" });
      assert.deepEqual(
        hits.map(({ id }) => id),
        ["note-0"],
      );
    }
    await writes;
    assert.ok(searches > 5);
  });

for (const place of ["folder", "bucket"] as const)
  test(`a server on a ${place} killed with a version held back never commits it`, {
    timeout: 300_000,
    skip: place === "bucket" && daily,
  }, async (t) => {
    const dir = await tempDir("killed-held");
    t.after(() => cleanup(dir));
    const s3 = place === "bucket" ? await startConditionalS3(t) : undefined;
    const [flags, env] = s3 ? bucketServer(s3) : [["--store", dir], {}];
    const start = async () => {
      const server = await serveProcess(t, [...flags, "--collection", "a"], env);
      const remote = new GroveIndexClient({ url: server.url, collection: "a", key: bearer });
      return { ...server, remote };
    };
    const submitted = async (remote: GroveIndexClient, text: string) => {
      const documents = { id: "doc", markdown: `lantern ${text}` };
      const { job } = await untilUnlocked(() => remote.submit({ documents }));
      assert.equal((await untilUnlocked(() => remote.controlJob(job, "pause"))).committed, 0);
      return job;
    };
    const first = await start();
    const earlier = await submitted(first.remote, "public");
    const later = await submitted(first.remote, "private");
    // A bucket holds the earlier one back while the later one waits. A folder's ledger has
    // replaced it at once.
    const waits = (remote: GroveIndexClient) =>
      until(async () => {
        const { blocked, superseded } = await remote.job(earlier);
        return s3 ? blocked?.code === "conflict" : superseded === 1;
      }, 120_000);
    // In a bucket the server dies with the result stored, before the queue's record says so.
    let staged = 0;
    s3?.onPut((path) => {
      if (path.includes("/ingest/staging/")) staged++;
      else if (staged && path.includes("/ingest.lance/")) first.child.kill("SIGKILL");
    });
    await untilUnlocked(() => first.remote.controlJob(earlier, "resume")).catch((error) => {
      if (!staged) throw error;
    });
    if (!s3) {
      await waits(first.remote);
      first.child.kill("SIGKILL");
    }
    await first.closed;
    const before = staged;

    const { remote } = await start();
    await waits(remote);
    assert.equal(staged, before, "the next server takes over the stored result");
    assert.equal((await remote.status()).documents, 0);
    await untilUnlocked(() => remote.controlJob(later, "resume"));
    for (const job of [later, earlier])
      await until(async () => (await remote.job(job)).outcome !== "running", 120_000);
    const { committed, superseded } = await remote.job(earlier);
    assert.deepEqual([committed, superseded], [0, 1]);
    const { hits } = await remote.find({ words: "lantern", mode: "keyword" });
    assert.deepEqual(
      hits.map(({ text }) => text?.trim()),
      ["lantern private"],
    );
  });
