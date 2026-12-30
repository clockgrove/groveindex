import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { waitForJob } from "../../src/client.ts";
import { lock } from "../../src/ledger-lock.ts";
import { bearer } from "../helpers/access.ts";
import { queuedAt } from "../helpers/lock-waiter.ts";
import { noBucket } from "../helpers/bucket.ts";
import { note, place } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

const timeout = 300_000;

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
  const { s3, serve } = await place(t, true);
  const { url, dir, client, copyClock } = await serve();
  const { ask, call } = await agent(t, url);
  await call("put", { documents: [note("a")] });
  await copyClock("idle");
  const before = s3.requests.length;
  s3.silent(true);
  // The save first waits for its turn behind another program, which counts too.
  const turn = await lock(dir, "step");
  t.after(() => turn.release());
  // The client ends a request after 60 seconds by itself, and would fail with its own error.
  const asked = ask("put", { documents: [note("b")] });
  await queuedAt(dir, "step");
  await copyClock("step");
  turn.release();
  await until(async () => s3.requests.length > before);
  await copyClock("expireAfterStep");
  const reply = await asked;
  assert.equal(reply.isError, true);
  const [said] = reply.content as { text: string }[];
  assert.equal(JSON.parse(said!.text).error.code, "unavailable");
  s3.silent(false);
  await call("put", { documents: [note("b")] });
  assert.equal((await client.list({ limit: 10 })).documents.length, 2);
});
