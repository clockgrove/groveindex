import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { request } from "node:http";
import { afterEach, it, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { cacheLimit, setCacheLimit } from "../src/lance-store.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { type ServerOptions, startServer } from "../src/server.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

afterEach(() => setCacheLimit(undefined));

async function serve(t: TestContext, options: Partial<ServerOptions>) {
  const dir = await tempDir("server-limits");
  const index = await LocalIndex.open({
    dir,
    collection: "notes",
    fields: FOLDER_FIELDS,
    embedder: new ScriptedEmbedder(),
  });
  const server = await startServer({ indexes: [index], keys, ...options });
  t.after(async () => {
    await server.close();
    index.close();
    await cleanup(dir);
  });
  return server.url;
}

const post = (url: string, body: string) =>
  fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body,
  });

const find = JSON.stringify({ collection: "notes", pad: "x".repeat(550) });

/** Sends the head and half of a body of 600 bytes, and holds the request open until `finish`. */
function hold(url: string) {
  const { port } = new URL(url);
  const req = request({
    port,
    method: "POST",
    path: "/v1/find",
    headers: {
      authorization: `Bearer ${bearer}`,
      "content-type": "application/json",
      "content-length": 600,
    },
  });
  req.on("error", () => {});
  const done = new Promise<void>((resolve) => req.on("close", resolve));
  req.write("{".padEnd(300, " "));
  return {
    finish: () => {
      req.end("}".padStart(300, " "));
      return done;
    },
  };
}

it("refuses a request past the body budget with quota_exceeded and when to retry", async (t) => {
  const url = await serve(t, { bodyBudget: 1000 });
  const held = hold(url);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const words = JSON.stringify({ collections: ["notes"], words: "" });
  const body = JSON.stringify({ collections: ["notes"], words: "x".repeat(600 - words.length) });
  const refused = await post(url, body);
  assert.equal(refused.status, 429);
  const { error } = (await refused.json()) as {
    error: { code: string; details: { retryAfterMs: number } };
  };
  assert.equal(error.code, "quota_exceeded");
  assert.ok(error.details.retryAfterMs > 0);
  assert.ok(Number(refused.headers.get("retry-after")) > 0);
  await held.finish();
  assert.equal((await post(url, body)).status, 200);
});

it("counts the bytes of a body sent in chunks", async (t) => {
  const url = await serve(t, { bodyBudget: 1000 });
  const held = hold(url);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const chunked = await fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{".padEnd(700, " ")));
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit);
  assert.equal(chunked.status, 429);
  assert.equal(
    ((await chunked.json()) as { error: { code: string } }).error.code,
    "quota_exceeded",
  );
  await held.finish();
});

it("refuses a body larger than the whole budget as too large", async (t) => {
  const url = await serve(t, { bodyBudget: 1000 });
  const response = await post(url, find + " ".repeat(500));
  assert.equal(response.status, 413);
  assert.equal(
    ((await response.json()) as { error: { code: string } }).error.code,
    "payload_too_large",
  );
});

it("rejects a body budget that is not a positive integer", async () => {
  for (const bodyBudget of [0, -1, 1.5, Number.NaN])
    await assert.rejects(startServer({ indexes: [], keys, bodyBudget, listen: false }), {
      code: "invalid_input",
    });
});

it("sets the cache limit and rejects one that is not a positive integer", async (t) => {
  await serve(t, { cacheLimit: 123456789, listen: false });
  assert.equal(cacheLimit(), 123456789);
  for (const bad of [0, -5, 1.5])
    await assert.rejects(startServer({ indexes: [], keys, cacheLimit: bad, listen: false }), {
      code: "invalid_input",
    });
});
