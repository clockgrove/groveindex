import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { Ledger } from "../../src/ledger.ts";
import { lock } from "../../src/ledger-lock.ts";
import { PartsAhead } from "../../src/parts-copy.ts";
import { sha256Hex } from "../../src/source.ts";
import { syncSource } from "../../src/sync-source.ts";
import { bearer } from "../helpers/access.ts";
import { queuedAt } from "../helpers/lock-waiter.ts";
import { noBucket, throughBucket } from "../helpers/bucket.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";
import { picture, pictures } from "../helpers/pictures.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const timeout = 600_000;
const PART = /\/queue\/[0-9a-f]{64}\.[0-9a-f]{16}\.[0-9a-f-]{36}$/;

/** A bucket and a server whose saves wait for its copy there. */
async function place(t: TestContext, clock = false) {
  const s3 = await throughBucket(t);
  const dir = await tempDir("parts-in-copy");
  cleanupLast(t, dir);
  const server = await serveProcess(
    t,
    [
      ...["--index", dir, "--copy", `${s3.root}/copy`, "--copy-endpoint", s3.endpoint],
      "--saved-in-copy",
    ],
    {
      AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    },
    ".",
    clock,
  );
  const sent: string[] = [];
  const syncs: string[] = [];
  const client = (signal?: AbortSignal, retries = 0) =>
    new GroveIndexClient({
      url: server.url,
      key: bearer,
      retries,
      fetch: (input, init) => {
        if (init?.method === "PUT") sent.push(String(input));
        if (String(input).endsWith("/sync")) syncs.push(String(input));
        return fetch(input, { ...init, ...(signal && { signal }) });
      },
    });
  /** The parts the bucket was sent, once for each time. */
  const uploaded = () => s3.puts.filter(({ key }) => PART.test(key)).map(({ key }) => key);
  /** Holds every part on its way to the bucket until released. */
  const hold = () => {
    const held = Promise.withResolvers<void>();
    const arrived = Promise.withResolvers<void>();
    s3.onPut(async (path) => {
      if (!PART.test(path)) return;
      arrived.resolve();
      await held.promise;
    });
    return { arrived: arrived.promise, release: () => held.resolve() };
  };
  /** The parts the bucket holds. */
  const kept = async () => {
    const reply = await fetch(
      `${s3.endpoint}/${s3.bucket}?list-type=2&prefix=${s3.prefix}/copy/queue/`,
    );
    return [...(await reply.text()).matchAll(/<Key>([^<]+)<\/Key>/g)]
      .map(([, key]) => key!)
      .filter((key) => PART.test(key));
  };
  /** Another publish is under way for longer than a save waits. */
  const busy = async () => {
    const held = await lock(dir, "publish", { timeoutMs: 60_000 });
    const expired = queuedAt(dir, "publish")
      .then(() => server.copyClock("expire"))
      .finally(() => held.release());
    expired.catch(() => {});
    t.after(() => expired);
  };
  const jobs = () => {
    const ledger = new DatabaseSync(join(dir, "ledger.db"), { readOnly: true });
    try {
      return ledger.prepare("SELECT count(DISTINCT job) AS n FROM documents").get()?.n;
    } finally {
      ledger.close();
    }
  };
  return {
    s3,
    url: server.url,
    dir,
    client,
    sent,
    syncs,
    uploaded,
    hold,
    kept,
    busy,
    jobs,
    copyClock: server.copyClock,
  };
}

const recording = () =>
  pictures({ lantern: [0, 1, 2].map((i) => picture(`red lantern ${i}`, 5 * 2 ** 20)) });

test("a small save is answered while a document's parts go to the bucket, and they leave it with the job", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { client, uploaded, hold, kept } = await place(t);
  const parts = hold();
  const large = syncSource(client(), recording(), { wait: false });
  await parts.arrived;
  // Another save is in the copy and answered meanwhile.
  await client().put({ id: "note", markdown: "a note about a kettle" });
  assert.deepEqual(
    (await client().list()).documents.map(({ id }) => id),
    ["note"],
  );
  parts.release();
  const queued = await large;
  assert.ok("jobs" in queued);
  // The job was answered with its parts in the bucket.
  assert.equal(uploaded().length, 3);
  assert.equal(new Set(uploaded()).size, 3);
  assert.equal((await waitForJob(client(), queued.jobs[0]!)).outcome, "committed");
  const { hits } = await client().find({ words: "red lantern 2", limit: 1 });
  assert.equal(hits[0]?.id, "lantern");
  // No publish sent a part again, and the bucket lets go of them once the job is done.
  await until(async () => (await kept()).length === 0);
  assert.equal(uploaded().length, 3);
});

test("a request that ended while its parts went to the bucket goes on when it is sent again", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { dir, client, sent, uploaded, hold } = await place(t);
  const parts = hold();
  const ended = new AbortController();
  const first = syncSource(client(ended.signal), recording(), { wait: false });
  first.catch(() => {});
  await parts.arrived;
  ended.abort();
  await assert.rejects(first);
  const again = syncSource(client(), recording(), { wait: false });
  parts.release();
  const queued = await again;
  const jobs = "jobs" in queued ? queued.jobs : [];
  if (jobs[0]) assert.equal((await waitForJob(client(), jobs[0])).outcome, "committed");
  // One job has the document, and no part went twice to the server or to the bucket.
  const ledger = new DatabaseSync(join(dir, "ledger.db"), { readOnly: true });
  t.after(() => ledger.close());
  assert.equal(ledger.prepare("SELECT count(DISTINCT job) AS n FROM documents").get()?.n, 1);
  assert.equal(sent.length, 3);
  assert.equal(uploaded().length, 3);
  assert.deepEqual(
    (await client().list()).documents.map(({ id }) => id),
    ["lantern"],
  );
});

const words = "a note about a lantern";
const listed = {
  id: "note",
  uri: "urn:note",
  version: "1",
  content: {
    sha256: sha256Hex(words),
    views: [{ view: "body", kind: "text" as const, text: words, sha256: sha256Hex(words) }],
  },
};

test("a sync that the copy does not confirm in time goes on by itself, and is made once", {
  timeout,
  skip: noBucket,
  concurrency: true,
}, async (t) => {
  await Promise.all([
    t.test("from the client, with its parts already sent", async (t) => {
      const { s3, client, sent, syncs, uploaded, busy, jobs } = await place(t, true);
      const holding = Promise.withResolvers<void>();
      let first = true;
      s3.onPut(async (path) => {
        if (!first || !PART.test(path)) return;
        first = false;
        await busy().then(holding.resolve, holding.reject);
      });
      const done = await syncSource(client(undefined, 3), recording());
      await holding.promise;
      assert.equal(done.written, 1);
      assert.equal(done.errors, undefined);
      // The listing, the document, and the document again.
      assert.equal(syncs.length, 3);
      assert.deepEqual([sent.length, uploaded().length, jobs()], [3, 3, 1]);
    }),
    t.test("from the client, before anything is sent", async (t) => {
      const { client, sent, syncs, uploaded, busy, jobs } = await place(t, true);
      await client().find({ words: "lantern" });
      await busy();
      const done = await syncSource(client(undefined, 3), recording());
      assert.equal(done.written, 1);
      assert.equal(syncs.length, 3);
      assert.deepEqual([sent.length, uploaded().length, jobs()], [3, 3, 1]);
    }),
    t.test("from the client, while its parts are on their way", async (t) => {
      const { dir, client, syncs, uploaded, hold, jobs, copyClock } = await place(t, true);
      // Keep the delete ahead of the parts. Expire confirmation during transfer,
      // while the bucket request still has its own full stall allowance.
      const deleting = await lock(dir, "delete", { timeoutMs: 60_000 });
      const parts = hold();
      const syncing = syncSource(client(undefined, 3), recording());
      await until(async () => syncs.length === 2);
      await queuedAt(dir, "delete");
      deleting.release();
      await parts.arrived;
      await copyClock("expire");
      await until(async () => syncs.length === 3);
      parts.release();
      const done = await syncing;
      assert.equal(done.written, 1);
      assert.equal(done.errors, undefined);
      // The listing, the document, and the document again.
      assert.equal(syncs.length, 3);
      assert.deepEqual([new Set(uploaded()).size, jobs()], [3, 1]);
    }),
    t.test("with rebuild, which empties the index once", async (t) => {
      const { client, syncs, busy, jobs } = await place(t, true);
      await busy();
      const queued = await client(undefined, 3).sync({ documents: [listed], rebuild: true });
      assert.ok("job" in queued);
      assert.equal((await waitForJob(client(), queued.job)).outcome, "committed");
      assert.equal(syncs.length, 2);
      assert.equal(jobs(), 1);
      assert.equal((await client().list()).documents.length, 1);
    }),
    t.test("but not for a later run, which finds what was removed since", async (t) => {
      const { client, busy } = await place(t, true);
      await busy();
      await assert.rejects(client().sync({ documents: [listed] }), { code: "unavailable" });
      await until(async () => (await client().list()).documents.length === 1);
      await client().remove({ all: true });
      const again = await client().sync({ documents: [listed] });
      assert.ok("job" in again);
      assert.equal((await waitForJob(client(), again.job)).outcome, "committed");
      assert.equal((await client().list()).documents.length, 1);
    }),
    t.test("from gidx index --server", async (t) => {
      const { url, client, busy, jobs } = await place(t, true);
      const docs = await tempDir("parts-in-copy-docs");
      t.after(() => cleanup(docs));
      for (const id of ["a", "b"])
        await writeFile(join(docs, `${id}.md`), `# ${id}\n\nA lantern\n`);
      await busy();
      process.env.GROVEINDEX_API_KEY = bearer;
      const { stdout } = await gidx(["index", docs, "--server", url]);
      assert.match(stdout, /indexed: 2 written/);
      assert.equal(jobs(), 1);
      assert.equal((await client().list()).documents.length, 2);
    }),
  ]);
});

test("a part sent ahead whose job never came leaves the copy once its bytes are no longer kept here", async (t) => {
  const dir = await tempDir("parts-ahead");
  const ledger = new Ledger(dir);
  t.after(async () => {
    ledger.close();
    await cleanup(dir);
  });
  const name = sha256Hex("a part");
  const key = `queue/${name}.${"0".repeat(16)}.${ledger.home()}`;
  // Its mark does not make a folder one that has a copy.
  assert.equal(ledger.copied(), false);
  const from = join(dir, "parts", "c", name);
  await mkdir(join(dir, "parts", "c"), { recursive: true });
  await writeFile(from, "a part");
  const created: string[] = [];
  const ahead = new PartsAhead({
    dir,
    ledger,
    closed: new AbortController().signal,
    create: async ({ key }) => void created.push(key),
  });
  await ahead.send([{ key, from }]);
  await ahead.send([{ key, from }]);
  assert.deepEqual(created, [key]);
  // While a request sent again could still name it, nothing deletes it.
  ledger.toDelete([key]);
  assert.equal(ahead.orphans(), false);
  assert.deepEqual(ledger.deletes(), []);
  await rm(from);
  assert.equal(ahead.orphans(), true);
  assert.deepEqual(ledger.deletes(), [key]);
});
