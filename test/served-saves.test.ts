import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { GroveIndexClient, waitForJob } from "../src/client.ts";
import { lock } from "../src/ledger-lock.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { bearer, keys } from "./helpers/access.ts";
import { noBucket } from "./helpers/bucket.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { note, place } from "./helpers/saved-in-copy.ts";
import { until } from "./helpers/until.ts";

const timeout = 300_000;

/** An embedder whose call for a text with `held` in it waits until the test lets it go. */
class Held extends ScriptedEmbedder {
  readonly began = Promise.withResolvers<void>();
  readonly go = Promise.withResolvers<void>();
  override async embedTexts(texts: string[]): Promise<Float32Array[]> {
    if (texts.some((text) => text.includes("held"))) {
      this.began.resolve();
      await this.go.promise;
    }
    return super.embedTexts(texts);
  }
}

/** A server in this process on a folder of its own. */
async function served(t: TestContext, embedder = new ScriptedEmbedder()) {
  const dir = await tempDir("served-saves");
  const local = await LocalIndex.open({ dir, embedder, fields: { size: "number" } });
  const server = await startServer({ indexes: [local], keys, host: "127.0.0.1", log: () => {} });
  t.after(async () => {
    await server.close();
    await local.close();
    await cleanup(dir);
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  return { dir, client };
}

/** An MCP client of a server's `/mcp`, with the client's own limit for a request. */
async function agent(t: TestContext, url: string) {
  const client = new Client({ name: "agent", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${bearer}` } },
    }),
  );
  t.after(() => client.close());
  const ask = (name: string, args: Record<string, unknown>) =>
    client.callTool({ name, arguments: args });
  const call = async (name: string, args: Record<string, unknown>) => {
    const reply = await ask(name, args);
    assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
  };
  return { ask, call };
}

test("saves that a server gets at once share commits, and two of one document end in the order they were answered", {
  timeout,
}, async (t) => {
  const { dir, client } = await served(t);
  await client.put(note("first"));
  const table = (await readdir(dir)).find((name) => name.startsWith("documents_"))!;
  const commits = async () => (await readdir(join(dir, table, "_versions"))).length;
  const before = await commits();

  const ids = Array.from({ length: 100 }, (_, i) => `at-once-${i}`);
  const again = async () => {
    for (let size = 1; size <= 3; size++) await client.put({ ...note("again"), fields: { size } });
  };
  const [, ...answers] = await Promise.all([again(), ...ids.map((id) => client.put(note(id)))]);
  assert.deepEqual(
    answers.map((answer) => "writtenIds" in answer && answer.writtenIds),
    ids.map((id) => [id]),
  );
  const made = (await commits()) - before;
  assert.ok(made < 50, `${made} commits for 103 saves`);
  assert.equal((await client.status()).documents, 102);
  assert.equal((await client.get({ id: "again" }))?.fields.size, 3);
});

test("a removal, a patch and a job do not wait for the model call of another caller's save", {
  timeout,
}, async (t) => {
  const embedder = new Held();
  // Let go before the server closes, which waits for the save.
  t.after(() => embedder.go.resolve());
  const { client } = await served(t, embedder);
  await client.put([note("stays"), note("goes")]);

  let answered = false;
  const slow = client.put({ id: "slow", markdown: "held by its model" }).then((answer) => {
    answered = true;
    return answer;
  });
  await embedder.began.promise;
  assert.equal((await client.remove(["goes"])).removed, 1);
  assert.equal((await client.patch(["stays"], { size: 1 })).patched, 1);
  const { job } = await client.submit({ documents: [note("of a job")] });
  assert.equal((await waitForJob(client, job)).outcome, "committed");
  assert.equal(answered, false);

  embedder.go.resolve();
  assert.deepEqual(await slow.then((answer) => "writtenIds" in answer && answer.writtenIds), [
    "slow",
  ]);
  const { documents } = await client.list({ limit: 10 });
  assert.deepEqual(documents.map(({ id }) => id).sort(), ["of a job", "slow", "stays"]);
});

test("saves over /mcp and the saves of a job share one change of the copy", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, swaps } = await place(t);
  const { url, client } = await serve();
  const { call } = await agent(t, url);
  const put = (id: string) => call("put", { documents: [note(id)] });
  await put("a");

  // While one change of `current` is under way, three saves over /mcp and a job of two wait for the next.
  const before = swaps();
  const arrived = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  let first = true;
  s3.onPut(async (path) => {
    if (!first || !path.endsWith("/current")) return;
    first = false;
    arrived.resolve();
    await held.promise;
  });
  t.after(() => held.resolve());
  const one = put("b");
  await arrived.promise;
  const more = ["c", "d", "e"].map(put);
  // The job is answered once the copy has it too.
  const submitted = client.submit({ documents: [note("f"), note("g")] });
  await until(async () => (await client.status()).copy?.lacking === 6);
  held.resolve();
  await Promise.all([one, ...more]);
  const { job } = await submitted;
  assert.equal((await waitForJob(client, job)).outcome, "committed");
  s3.onPut(undefined);
  assert.equal(swaps(), before + 2);
  const { documents } = await client.list({ limit: 10 });
  assert.deepEqual(documents.map(({ id }) => id).sort(), ["a", "b", "c", "d", "e", "f", "g"]);
});

test("a save over /mcp is told that the bucket did not confirm it before the client gives up", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const { url, dir, client } = await serve();
  const { ask, call } = await agent(t, url);
  await call("put", { documents: [note("a")] });
  s3.silent(true);
  // The save first waits for its turn behind another program, which counts too.
  const turn = await lock(dir, "step");
  t.after(() => turn.release());
  // The client ends a request after 60 seconds by itself, and would fail with its own error.
  const asked = ask("put", { documents: [note("b")] });
  await sleep(20_000);
  turn.release();
  const reply = await asked;
  assert.equal(reply.isError, true);
  const [said] = reply.content as { text: string }[];
  assert.equal(JSON.parse(said!.text).error.code, "unavailable");
  s3.silent(false);
  await call("put", { documents: [note("b")] });
  assert.equal((await client.list({ limit: 10 })).documents.length, 2);
});
