import assert from "node:assert/strict";
import { watch as watchFiles } from "node:fs";
import { test } from "node:test";
import { note, untilUnlocked } from "../bench/container/expected.ts";
import { GroveIndexClient } from "../src/client.ts";
import type { LocalIndexOptions } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { withServerHttp } from "../src/open-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { bucketServer, killedAgainAndAgain, killedAt } from "./helpers/killed-server.ts";
import { serveProcess } from "./helpers/serve.ts";
import { until } from "./helpers/until.ts";

const daily = !process.env.GROVEINDEX_TEST_PROOFS && "run daily; set GROVEINDEX_TEST_PROOFS=1";

test("a killed server on a folder loses nothing it answered", { timeout: 600_000 }, async (t) => {
  const dir = await tempDir("killed");
  t.after(() => cleanup(dir));
  await killedAgainAndAgain(t, 12, [0, 1_500], ["--store", dir], {});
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
