import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { watch as watchFiles } from "node:fs";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { GroveIndexClient } from "../src/client.ts";
import { GroveIndexError } from "../src/errors.ts";
import type { LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { serveProcess } from "./helpers/serve.ts";

const IDS = 8;
/** One word per version, so that a search shows which one is there. */
const word = (id: string, version: number) => `${id.replace("-", "")}version${version}`;
const note = (id: string, version: number) => ({
  id,
  metadata: { version },
  markdown: [1, 2, 3].map((n) => `# Part ${n}\n\n${word(id, version)} lantern ${n}.`).join("\n\n"),
});

/** What each document is known to hold (0 when it is gone), and what a write without an answer asked for. */
class Expected {
  readonly known = new Map<string, number>();
  readonly asked = new Map<string, Set<number>>();
  readonly jobs = new Map<string, string[]>();
  /**
   * What was written without an answer since the last answered write. The next writer finishes what a
   * killed one had begun, so a search can show such a write only after another one is answered.
   */
  private readonly open = new Set<string>();

  async write(ids: string[], version: number, run: () => Promise<unknown>) {
    for (const id of ids) {
      const asked = this.asked.get(id) ?? new Set();
      this.asked.set(id, asked.add(version));
      this.open.add(id);
    }
    await run();
    this.open.clear();
    for (const id of ids) {
      this.known.set(id, version);
      this.asked.delete(id);
    }
  }

  async check(remote: GroveIndexClient) {
    for (const [job, ids] of this.jobs) {
      let status = await remote.job(job);
      while (status.outcome === "running") {
        await sleep(100);
        status = await remote.job(job);
      }
      assert.deepEqual([status.outcome, status.committed], ["committed", ids.length]);
      for (const id of ids) this.known.set(id, 1);
    }
    this.jobs.clear();
    const { documents } = await remote.list({ limit: 1000 });
    const there = new Set(documents.map(({ id }) => id));
    assert.equal(there.size, documents.length, "a document is listed twice");
    for (const id of new Set([...this.known.keys(), ...this.asked.keys()])) {
      const stored = await remote.get({ id });
      const version = Number((stored?.metadata as { version?: number } | undefined)?.version ?? 0);
      const allowed = [this.known.get(id) ?? 0, ...(this.asked.get(id) ?? [])];
      assert.ok(allowed.includes(version), `${id} holds ${version}, not one of ${allowed}`);
      // A job whose submission got no answer can still be running.
      if (id.startsWith("job-") && this.asked.has(id)) continue;
      assert.equal(there.has(id), version > 0, `${id} in the list`);
      for (const v of new Set([...allowed, version])) {
        if (!v) continue;
        const { hits } = await remote.find({ words: word(id, v), mode: "keyword" });
        const found = hits.filter((hit) => hit.id === id);
        assert.equal(found.length, v === version ? 1 : 0, `${id}: version ${v} of ${version}`);
      }
      this.known.set(id, version);
      if (!this.open.has(id)) this.asked.delete(id);
    }
  }
}

/** Calls back at each new file of the store whose path holds one of the watched names. */
type Watch = (seen: (path: string) => void) => () => void;

/** Kills a server at its first file of an index, and another at its first file of a deletion. */
async function killedAt(t: TestContext, flags: string[], env: NodeJS.ProcessEnv, watch: Watch) {
  const expected = new Expected();
  const start = async () => {
    const server = await serveProcess(t, [...flags, "--collection", "a"], env);
    const remote = new GroveIndexClient({ url: server.url, collection: "a", key: bearer });
    await expected.check(remote);
    return { ...server, remote };
  };
  /**
   * Kills the server when a write makes a file under `folder`, so that the write gets no answer. A
   * system can report a file only once the write is answered. Then the next write gets its turn.
   */
  const during = async (
    folder: string,
    server: Awaited<ReturnType<typeof start>>,
    write: () => Promise<unknown>,
    prepare?: () => Promise<unknown>,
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
  await during("/_indices/", first, () => put(first.remote));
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

/** Sends a write until it is answered. A new server waits for the lease of the one before it. */
async function untilUnlocked<T>(run: () => Promise<T>, stopped = () => false): Promise<T> {
  for (;;) {
    try {
      return await run();
    } catch (error) {
      if (stopped() || !(error instanceof GroveIndexError) || error.code !== "store_locked")
        throw error;
      await sleep(Math.min(Number(error.details?.retryAfterMs ?? 0) + 100, 5_000));
    }
  }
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
  for (let kill = 0; kill <= kills; kill++) {
    const { url, child, closed } = await serveProcess(t, [...flags, "--collection", "a"], env);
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
  }
  assert.ok(answered >= kills);
  t.diagnostic(`${kills} kills, ${answered} answered writes`);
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
  const s3 = await startConditionalS3(t);
  await killedAt(t, ...bucketServer(s3), (seen) => {
    s3.onPut(seen);
    return () => s3.onPut(undefined);
  });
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
