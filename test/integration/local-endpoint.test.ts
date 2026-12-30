import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { localTextEmbedder } from "../../src/index.ts";
import { statusFor } from "../../src/wire.ts";

const model = "example:large";

async function stub() {
  const calls: { url?: string; auth?: string; model: string; input: string[] }[] = [];
  const server = createServer(async (req, res) => {
    const body = (await json(req)) as { model: string; input: string[] };
    calls.push({
      url: req.url,
      auth: req.headers.authorization,
      model: body.model,
      input: body.input,
    });
    if (body.input[0] === "redirect") {
      res.writeHead(307, { location: "/different" }).end();
      return;
    }
    const data = body.input.map((text, index) => ({
      index: text === "duplicate" ? 0 : index,
      embedding: text === "zero" ? [0, 0] : index % 2 ? [0, 4] : [3, 0],
    }));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: data.reverse() }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    calls,
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    close: () => server[Symbol.asyncDispose](),
  };
}

test("local text probes dimensions and restores vector order across batches without an ambient key", async (t) => {
  const { baseUrl, calls, close } = await stub();
  t.after(close);
  const previous = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "ambient";
  t.after(() => {
    if (previous === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previous;
  });
  const space = await localTextEmbedder({ baseUrl: baseUrl + "/", model });
  assert.equal(space.dimension, 2);
  assert.deepEqual(space.localEndpoint, { host: new URL(baseUrl).host, model, local: true });
  const texts = Array.from({ length: 35 }, (_, i) => String(i));
  const vectors = await space.embedTexts(texts);
  assert.deepEqual(
    vectors.map((v) => [...v]),
    texts.map((_, i) => (i % 2 ? [0, 1] : [1, 0])),
  );
  assert.deepEqual(
    calls,
    [["dimension probe"], texts.slice(0, 32), texts.slice(32)].map((input) => ({
      url: "/v1/embeddings",
      auth: undefined,
      model,
      input,
    })),
  );
});

test("local text uses only the named key, refuses redirects and checks every response", async (t) => {
  const { baseUrl, calls, close } = await stub();
  t.after(close);
  const keyEnv = "GIDX_TEST_TEXT_ENDPOINT_KEY";
  const options = { baseUrl, model, keyEnv, dimension: 2 };
  await assert.rejects(localTextEmbedder(options), { code: "credential_missing" });
  process.env[keyEnv] = "example-key";
  t.after(() => {
    delete process.env[keyEnv];
  });
  const space = await localTextEmbedder(options);
  await assert.rejects(space.embedTexts(["redirect"]), { code: "unavailable" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.auth, "Bearer example-key");
  assert.ok(!JSON.stringify(space).includes("example-key"));
  await assert.rejects(space.embedTexts(["zero"]), { code: "remote_failed" });
  await assert.rejects(space.embedTexts(["a", "duplicate"]), { code: "remote_failed" });
  const wrong = await localTextEmbedder({ ...options, dimension: 3 });
  await assert.rejects(wrong.embedTexts(["a"]), {
    code: "embedder_changed",
    details: { expected: 3, got: 2 },
  });
});

test("a stopped local text server is unavailable and names the endpoint", async () => {
  const { baseUrl, close } = await stub();
  await close();
  await assert.rejects(localTextEmbedder({ baseUrl, model }), {
    code: "unavailable",
    message: `Text endpoint ${new URL(baseUrl).host} is unavailable.`,
  });
  assert.equal(statusFor("unavailable"), 503);
});

test("only localhost, loopback and private IP literals are local without explicit permission", async () => {
  const options = { model, dimension: 2 };
  for (const host of [
    "localhost",
    "127.5.6.7",
    "[::1]",
    "[fd00::1]",
    "10.1.2.3",
    "172.31.0.1",
    "192.168.0.1",
  ]) {
    const space = await localTextEmbedder({ ...options, baseUrl: `http://${host}/v1` });
    assert.equal(space.localEndpoint.local, true, host);
  }
  for (const host of [
    "localhost.example",
    "172.32.0.1",
    "192.169.0.1",
    "[2001:db8::1]",
    "0.0.0.0",
  ]) {
    const baseUrl = `https://${host}/v1`;
    await assert.rejects(localTextEmbedder({ ...options, baseUrl }), { code: "invalid_input" });
    const space = await localTextEmbedder({ ...options, baseUrl, allowPublic: true });
    assert.equal(space.localEndpoint.local, false, host);
  }
  for (const baseUrl of [
    "file:///v1",
    "http://user@localhost",
    "http://localhost?key=x",
    "http://localhost/#path",
  ]) {
    await assert.rejects(localTextEmbedder({ ...options, baseUrl, allowPublic: true }), {
      code: "invalid_input",
    });
  }
});
