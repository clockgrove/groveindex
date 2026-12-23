import assert from "node:assert/strict";
import { test } from "node:test";
import { answered } from "../deploy/cloudflare/src/answer.ts";
import { GroveIndexClient } from "../src/client.ts";

test("a container that is not up yet costs a read a retry and nothing else", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const answers = [
    new Response("Failed to start container: no port", { status: 500 }),
    new Response("Container suddenly disconnected, try again", { status: 500 }),
    Response.json({}),
  ];
  const client = new GroveIndexClient({
    url: "https://index.example",
    key: "key",
    fetch: async () => answered(answers.shift()!),
  });
  await client.warm();
  assert.equal(answers.length, 0);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /no port/);

  // A write may have reached the server, so it is the caller's to repeat.
  answers.push(new Response("Container suddenly disconnected, try again", { status: 500 }));
  await assert.rejects(client.remove(["doc"]), { code: "unavailable" });
});

test("the server's own answers pass through", async () => {
  for (const response of [
    Response.json({ error: { code: "internal", message: "x" } }, { status: 500 }),
    new Response(null, { status: 503 }),
    new Response("# metrics", { status: 200 }),
  ])
    assert.equal(await answered(response), response);
});
