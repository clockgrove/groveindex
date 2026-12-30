import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { Ledger } from "../../src/ledger.ts";
import { LocalIndex } from "../../src/local.ts";
import { startServer } from "../../src/server.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { CountingEmbedder } from "../helpers/source.ts";
import { until, within } from "../helpers/until.ts";

class HeldEmbedder extends CountingEmbedder {
  readonly started = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  held = false;

  override async embedTexts(texts: string[]) {
    if (this.held) {
      this.started.resolve();
      await this.release.promise;
    }
    return super.embedTexts(texts);
  }
}

async function serve(t: TestContext, stopTimeoutMs?: number) {
  const dir = await tempDir("serve-stop");
  const embedder = new HeldEmbedder();
  const index = await LocalIndex.open({
    dir,
    collection: "notes",
    fields: FOLDER_FIELDS,
    embedder,
  });
  // A search of an empty index would not embed its words.
  await index.put({ id: "hello", markdown: "hello" });
  embedder.held = true;
  const server = await startServer({ indexes: [index], keys, stopTimeoutMs });
  t.after(async () => {
    embedder.release.resolve();
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return { server, embedder };
}

const find = (url: string) =>
  fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ collections: ["notes"], words: "hello" }),
  });

it("finishes the requests in progress, refuses new ones, then closes", async (t) => {
  const { server, embedder } = await serve(t);
  const running = find(server.url);
  await within(embedder.started.promise, "search started");
  let closed = false;
  const closing = server.close().then(() => {
    closed = true;
  });
  const after = await find(server.url).then(
    (r) => r.status,
    () => "refused",
  );
  assert.ok(after === 503 || after === "refused", String(after));
  assert.equal(closed, false);
  embedder.release.resolve();
  const answer = await running;
  assert.equal(answer.status, 200);
  await closing;
});

it("stops waiting for requests in progress after the stop timeout", async (t) => {
  const { server, embedder } = await serve(t, 100);
  const running = find(server.url).catch(() => undefined);
  await within(embedder.started.promise, "search started");
  const started = Date.now();
  await within(server.close(), "server closed", 1500);
  assert.ok(Date.now() - started >= 90);
  assert.equal(await running, undefined);
});

it("ends a put and a job's document at the stop timeout, and the next server makes the job's", async (t) => {
  const dir = await tempDir("serve-cut");
  cleanupLast(t, dir);
  const embedder = new HeldEmbedder();
  const start = async () => {
    const server = await startServer({ store: { dir }, embedder, keys, stopTimeoutMs: 500 });
    t.after(() => server.close());
    await server.warm();
    return server;
  };
  const put = (url: string, body: object) =>
    fetch(`${url}/v1/collections/default/put`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const first = await start();
  embedder.held = true;
  t.after(() => embedder.release.resolve());
  const asked = embedder.texts;
  // The job first: a request to queue one waits for the put before it.
  const queued = await put(first.url, {
    documents: { id: "queued", markdown: "a harbour" },
    job: true,
  });
  await within(embedder.started.promise, "job started");
  const waiting = put(first.url, { documents: { id: "put", markdown: "a lantern" } }).then(
    ({ status }) => status,
    () => "cut off",
  );
  const { job } = (await queued.json()) as { job: string };
  const ledger = new Ledger(dir);
  try {
    await until(async () => ledger.waiting().some(({ id }) => id === "put"));
  } finally {
    ledger.close();
  }
  const started = Date.now();
  await within(first.close(), "first server closed");
  const ms = Date.now() - started;
  // Far from the 20 seconds that a stop takes by default.
  assert.ok(ms >= 450 && ms < 15_000, `closed after ${ms} ms`);
  assert.equal(await waiting, "cut off");
  assert.equal(embedder.texts, asked, "no model call had ended");

  embedder.held = false;
  embedder.release.resolve();
  const { url } = await start();
  const client = new GroveIndexClient({ url, key: bearer });
  assert.equal((await waitForJob(client, job)).outcome, "committed");
  assert.deepEqual(
    (await client.list()).documents.map(({ id }) => id),
    ["queued"],
  );
});

// Windows has no such signal: a process sent one is ended at once.
const skip = process.platform === "win32" && "Windows ends the process itself";
it("exits with code 0 on SIGTERM", { skip }, async (t) => {
  const { child, closed } = await serveProcess(t, [], {});
  child.kill("SIGTERM");
  const [code] = await within(closed, "server exited", 8000);
  assert.equal(code, 0);
});
