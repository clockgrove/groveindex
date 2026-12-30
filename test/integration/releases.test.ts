import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Expected, note, untilUnlocked } from "../../bench/container/expected.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { bearer, configFile } from "../helpers/access.ts";
import { cleanupLast, git, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

/** The release before this one. Until 1.0 it is a commit on main: 0.7.2 writes another format. */
const PREVIOUS = "1702e4f76f4f89e7b36b3fb72719e753e9691458";

/** The package's source as the release before had it, on this one's dependencies. */
async function previous(t: TestContext) {
  const root = await tempDir("previous");
  cleanupLast(t, root);
  const repo = join(import.meta.dirname, "../..");
  try {
    git(repo, "cat-file", "-e", `${PREVIOUS}^{commit}`);
  } catch {
    // A checkout in CI has one commit.
    git(repo, "fetch", "--quiet", "--depth=1", "origin", PREVIOUS);
  }
  const tar = join(root, "source.tar");
  git(repo, "archive", "-o", tar, PREVIOUS, "src", "package.json");
  execFileSync("tar", ["-xf", tar, "-C", root]);
  await symlink(join(repo, "node_modules"), join(root, "node_modules"), "junction");
  // A version of its own, as the index names its last writer.
  const file = join(root, "src/version.ts");
  const source = await readFile(file, "utf8");
  const named = source.replace(/packageVersion = "[^"]+"/, 'packageVersion = "1.0.0-rc.0"');
  assert.notEqual(named, source);
  await writeFile(file, named);
  return root;
}

test("two releases on one folder lose nothing, through a kill of each and back to the older one", {
  timeout: 300_000,
}, async (t) => {
  const dir = await tempDir("releases");
  cleanupLast(t, dir);
  const older = await previous(t);
  const config = await configFile({ fields: { group: "string" } });
  const flags = ["--index", dir, "--collection", "a", "--config", config];
  const start = async (root?: string) => {
    const server = await serveProcess(t, flags, {}, root);
    return {
      ...server,
      remote: new GroveIndexClient({ url: server.url, collection: "a", key: bearer }),
    };
  };
  type Server = Awaited<ReturnType<typeof start>>;
  const all: Expected[] = [];
  /** Saves, patches, removals and jobs on one server, one after another, until it is stopped or killed. */
  const working = ({ remote, child, closed }: Server, name: string) => {
    const expected = new Expected();
    all.push(expected);
    let stopped = false;
    let rounds = 0;
    const send = <T>(run: () => Promise<T>) => untilUnlocked(run, () => stopped);
    const done = (async () => {
      for (let v = 1; !stopped; v++) {
        const ids = [`${name}-${v}`, `${name}-${v + 1}`];
        await expected.write(ids, v, () => send(() => remote.put(ids.map((id) => note(id, v)))));
        await expected.patch(ids, v, (fields) => send(() => remote.patch(ids, fields)));
        await expected.write([ids[0]!], 0, () => send(() => remote.remove([ids[0]!])));
        const queued = [`job-${name}${v}`];
        for (const id of queued) expected.asked.set(id, new Set([1]));
        const { job } = await send(() =>
          remote.submit({ documents: queued.map((id) => note(id, 1)) }),
        );
        expected.jobs.set(job, queued);
        rounds = v;
      }
    })();
    done.catch(() => {});
    return {
      some: async () => {
        const from = rounds;
        await until(async () => rounds > from + 1, 120_000);
      },
      stop: () => {
        stopped = true;
        return done;
      },
      kill: async () => {
        await sleep(Math.random() * 300);
        stopped = true;
        child.kill("SIGKILL");
        await closed;
        await done.catch(() => {});
      },
    };
  };
  const check = async ({ remote }: Server) => {
    for (const expected of all) await expected.check(remote);
  };
  /** A job that one release queues and that the other one does. */
  const paused = async ({ remote }: Server, id: string) => {
    const { job } = await untilUnlocked(() =>
      remote.submit({ documents: [note(id, 1), note(`${id}more`, 1)] }),
    );
    assert.equal((await untilUnlocked(() => remote.controlJob(job, "pause"))).outcome, "paused");
    return job;
  };
  const resumed = async ({ remote }: Server, job: string) => {
    await untilUnlocked(() => remote.controlJob(job, "resume"));
    await until(async () => (await remote.job(job)).outcome === "committed", 120_000);
  };

  // The update: the new release starts beside the old one, which is killed while both write.
  const first = await start(older);
  const ofOld = await paused(first, "kept-old");
  const old = working(first, "a");
  await old.some();
  const second = await start();
  const now = working(second, "b");
  await Promise.all([old.some(), now.some()]);
  await old.kill();
  await now.some();
  await resumed(second, ofOld);
  const ofNew = await paused(second, "kept-new");

  // And back: the old release starts beside the new one, which is killed.
  const third = await start(older);
  const back = working(third, "c");
  await Promise.all([back.some(), now.some()]);
  await now.kill();
  await back.some();
  await back.stop();
  await resumed(third, ofNew);
  await check(third);
  assert.equal((await third.remote.status()).format?.groveIndexVersion, "1.0.0-rc.0");
  for (const id of ["kept-old", "kept-oldmore", "kept-new", "kept-newmore"])
    assert.equal((await third.remote.get({ id }))?.id, id);
});

test("work that a later release queued stays waiting, and the status says so", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("newer-work");
  cleanupLast(t, dir);
  const embedder = new ScriptedEmbedder();
  const open = async () => {
    const index = await LocalIndex.open({ dir, embedder, fields: {} });
    t.after(() => index.close());
    return index;
  };
  const before = await open();
  const saves = await before.queue();
  const { job } = await saves.submit({
    documents: ["one", "two", "three"].map((id) => note(id, 1)),
  });
  await saves.control(job, "pause");
  // The later release also gave the request's file another form.
  const [name] = await readdir(join(dir, "queue"));
  const file = join(dir, "queue", name!);
  const sent = await readFile(file, "utf8");
  await writeFile(file, `{"format":2,"later":[]}`);
  await before.close();

  const index = await open();
  const jobs = await index.jobs();
  await jobs.control(job, "resume");
  // Other work goes on, also on a document of that job.
  await index.put(note("two", 2));
  const { job: other } = await (await index.queue()).submit({ documents: [note("four", 1)] });
  await until(async () => (await jobs.status(other)).outcome === "committed", 120_000);
  assert.deepEqual((await index.status()).newerWork, { documents: 2, formats: [2] });
  const waiting = await jobs.status(job);
  assert.deepEqual([waiting.outcome, waiting.failed, waiting.superseded], ["running", 0, 1]);
  // That file may hold what was removed, so no removal is called complete.
  await index.remove(["two"]);
  assert.equal((await index.finishRemoval({ now: true })).complete, false);
  await index.close();

  await writeFile(file, sent);
  const after = await open();
  const again = await after.jobs();
  await until(async () => (await again.status(job)).outcome === "committed", 120_000);
  const status = await after.status();
  assert.equal(status.newerWork, undefined);
  assert.equal(status.documents, 3);
  assert.equal((await after.finishRemoval({ now: true })).complete, true);
});
