import assert from "node:assert/strict";
import { test } from "node:test";
import { answered, repeated, STARTING } from "../../deploy/cloudflare/src/answer.ts";
import { GroveIndexClient } from "../../src/client.ts";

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

test("a read that is cut off is sent once more, and a write is not", async (t) => {
  t.mock.method(console, "error", () => {});
  const cut = new ReadableStream({ start: (c) => c.error(new Error("reset")) });
  const send = async (path: string, ...answers: (Response | Error)[]) => {
    const bodies: string[] = [];
    const request = new Request(`https://index.example/v1/indexes/x/${path}`, {
      method: "POST",
      body: "words",
    });
    const response = repeated(request, async (request) => {
      bodies.push(await request.text());
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    });
    return { bodies, text: await response.then((r) => r.text()).catch(() => "failed") };
  };
  for (const lost of [new Error("reset"), new Response(cut)])
    assert.deepEqual(await send("find", lost, new Response("found")), {
      bodies: ["words", "words"],
      text: "found",
    });
  assert.deepEqual(await send("put", new Error("reset")), { bodies: ["words"], text: "failed" });
  // It has waited long enough.
  assert.equal((await send("find", new Error(STARTING))).bodies.length, 1);
});

test("the server's own answers pass through", async () => {
  const response = Response.json({ error: { code: "internal", message: "x" } }, { status: 500 });
  assert.equal(await answered(async () => response), response);
});
