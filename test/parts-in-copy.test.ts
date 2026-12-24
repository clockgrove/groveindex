import assert from "node:assert/strict";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type TestContext, test } from "node:test";
import { GroveIndexClient, waitForJob } from "../src/client.ts";
import { Ledger } from "../src/ledger.ts";
import { PartsAhead } from "../src/parts-copy.ts";
import { sha256Hex } from "../src/source.ts";
import { syncSource } from "../src/sync-source.ts";
import { bearer } from "./helpers/access.ts";
import { startConditionalS3 } from "./helpers/conditional-s3.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { picture, pictures } from "./helpers/pictures.ts";
import { serveProcess } from "./helpers/serve.ts";
import { until } from "./helpers/until.ts";

const timeout = 600_000;
const PART = /\/queue\/[0-9a-f]{64}\.[0-9a-f]{16}\.[0-9a-f-]{36}$/;

/** A bucket and a server whose saves wait for its copy there. */
async function place(t: TestContext) {
  const s3 = await startConditionalS3(t);
  const dir = await tempDir("parts-in-copy");
  t.after(() => cleanup(dir));
  const server = await serveProcess(
    t,
    [
      ...["--index", dir, "--copy", `s3://${s3.bucket}/copy`, "--copy-endpoint", s3.endpoint],
      "--saved-in-copy",
    ],
    {
      AWS_ACCESS_KEY_ID: s3.credentials.accessKeyId,
      AWS_SECRET_ACCESS_KEY: s3.credentials.secretAccessKey,
    },
  );
  const sent: string[] = [];
  const client = (signal?: AbortSignal) =>
    new GroveIndexClient({
      url: server.url,
      key: bearer,
      retries: 0,
      fetch: (input, init) => {
        if (init?.method === "PUT") sent.push(String(input));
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
    const reply = await fetch(`${s3.endpoint}/${s3.bucket}?list-type=2&prefix=copy/queue/`);
    return [...(await reply.text()).matchAll(/<Key>([^<]+)<\/Key>/g)]
      .map(([, key]) => key!)
      .filter((key) => PART.test(key));
  };
  return { dir, client, sent, uploaded, hold, kept };
}

const recording = () =>
  pictures({ lantern: [0, 1, 2].map((i) => picture(`red lantern ${i}`, 5 * 2 ** 20)) });

test("a small save is answered while a document's parts go to the bucket, and they leave it with the job", {
  timeout,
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
  await until(async () => {
    const { hits } = await client().find({ words: "red lantern 2", limit: 1 });
    return hits[0]?.id === "lantern";
  });
  // No publish sent a part again, and the bucket lets go of them once the job is done.
  await until(async () => (await kept()).length === 0);
  assert.equal(uploaded().length, 3);
});

test("a request that ended while its parts went to the bucket goes on when it is sent again", {
  timeout,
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
