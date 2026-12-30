import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { GroveIndexClient, waitForJob } from "../../src/client.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { startServer } from "../../src/server.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { CountingEmbedder } from "../helpers/source.ts";

class SlowEmbedder extends CountingEmbedder {
  ms: number;
  constructor(ms: number) {
    super();
    this.ms = ms;
  }
  override async embedTexts(texts: string[]) {
    await new Promise((resolve) => setTimeout(resolve, this.ms));
    return super.embedTexts(texts);
  }
}

async function serve(t: TestContext, ms: number, stopTimeoutMs?: number) {
  const dir = await tempDir("serve-stop");
  const embedder = new SlowEmbedder(0);
  const index = await LocalIndex.open({
    dir,
    collection: "notes",
    fields: FOLDER_FIELDS,
    embedder,
  });
  // A search of an empty index would not embed its words.
  await index.put({ id: "hello", markdown: "hello" });
  embedder.ms = ms;
  const server = await startServer({ indexes: [index], keys, stopTimeoutMs });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  return server;
}

const find = (url: string) =>
  fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: JSON.stringify({ collections: ["notes"], words: "hello" }),
  });

it("finishes the requests in progress, refuses new ones, then closes", async (t) => {
  const server = await serve(t, 500);
  const running = find(server.url);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const started = Date.now();
  const closing = server.close();
  const after = await find(server.url).then(
    (r) => r.status,
    () => "refused",
  );
  assert.ok(after === 503 || after === "refused", String(after));
  const answer = await running;
  assert.equal(answer.status, 200);
  await closing;
  assert.ok(Date.now() - started >= 250);
});

it("stops waiting for requests in progress after the stop timeout", async (t) => {
  const server = await serve(t, 3000, 100);
  const running = find(server.url).catch(() => undefined);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const started = Date.now();
  await server.close();
  assert.ok(Date.now() - started < 1500);
  await running;
});

it("ends a put and a job's document at the stop timeout, and the next server makes the job's", async (t) => {
  const dir = await tempDir("serve-cut");
  cleanupLast(t, dir);
  const embedder = new SlowEmbedder(0);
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
  embedder.ms = 9000;
  const asked = embedder.texts;
  // The job first: a request to queue one waits for the put before it.
  const queued = await put(first.url, {
    documents: { id: "queued", markdown: "a harbour" },
    job: true,
  });
  const waiting = put(first.url, { documents: { id: "put", markdown: "a lantern" } }).then(
    ({ status }) => status,
    () => "cut off",
  );
  const { job } = (await queued.json()) as { job: string };
  await new Promise((resolve) => setTimeout(resolve, 1000));
  const started = Date.now();
  await first.close();
  const ms = Date.now() - started;
  assert.ok(ms >= 450 && ms < 2500, `closed after ${ms} ms`);
  assert.equal(await waiting, "cut off");
  assert.equal(embedder.texts, asked, "no model call had ended");

  embedder.ms = 0;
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
  const [code] = await Promise.race([
    closed,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("did not exit")), 8000)),
  ]);
  assert.equal(code, 0);
});
