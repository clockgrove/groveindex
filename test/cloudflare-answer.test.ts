import assert from "node:assert/strict";
import { test } from "node:test";
import { answered } from "../deploy/cloudflare/src/answer.ts";
import { GroveIndexClient } from "../src/client.ts";

const gone = async (): Promise<Response> => {
  throw new Error("The container is not running");
};

test("a server that is not up yet costs a read a retry and nothing else", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const asks = [gone, gone, async () => Response.json({})];
  const client = new GroveIndexClient({
    url: "https://index.example",
    key: "key",
    fetch: async () => answered(asks.shift()!),
  });
  await client.warm();
  assert.equal(asks.length, 0);
  assert.match(String(log.mock.calls[0]?.arguments[0]), /not running/);

  // A write may have reached the server, so it is the caller's to repeat.
  asks.push(gone);
  await assert.rejects(client.remove(["doc"]), { code: "unavailable" });
});

test("the server's own answers pass through", async () => {
  const response = Response.json({ error: { code: "internal", message: "x" } }, { status: 500 });
  assert.equal(await answered(async () => response), response);
});
