import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { request } from "node:http";
import { afterEach, it, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { createKey } from "../../src/keys.ts";
import { cacheLimit, setCacheLimit } from "../../src/lance-store.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type ServerOptions, startServer } from "../../src/server.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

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
    await index.close();
    await cleanup(dir);
  });
  return server.url;
}

const post = (url: string, body: string, key = bearer) =>
  fetch(`${url}/v1/find`, {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body,
  });

const find = JSON.stringify({ collection: "notes", pad: "x".repeat(550) });

/** Sends the head and the first bytes of a body of 600, and holds the request open until `finish`. */
function hold(url: string, sent = 500) {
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
  req.write("{".padEnd(sent, " "));
  return {
    finish: () => {
      req.end("}".padStart(600 - sent, " "));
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

it("takes from a caller that only reads what its examples need", async (t) => {
  const reader = createKey({ scope: "read", label: "reader" });
  const url = await serve(t, {
    keys: [...keys, reader.entry],
    queryCaps: { maxLikeBytes: 100 },
  });
  const body = JSON.stringify({ collections: ["notes"], pad: "x".repeat(4 * 2 ** 20 + 200) });
  assert.equal((await post(url, body)).status, 400);
  const refused = await post(url, body, reader.secret);
  assert.equal(refused.status, 413);
  const { error } = (await refused.json()) as { error: { details: { limit: number } } };
  assert.equal(error.details.limit, 4 * 2 ** 20 + 200);
});

it("counts each object and list of a body against the budget", async (t) => {
  const url = await serve(t, { bodyBudget: 10_000 });
  const body = (examples: number) =>
    JSON.stringify({ collections: ["notes"], like: Array(examples).fill({}) });
  const status = async (examples: number) => (await post(url, body(examples))).status;
  assert.equal(await status(100), 400);
  assert.equal(await status(150), 413);
  const held = hold(url);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await status(105), 429);
  await held.finish();
  assert.equal(await status(105), 400);
});

it("counts the values of a body, and less for those of a list of numbers", async (t) => {
  const url = await serve(t, { bodyBudget: 10_000 });
  const status = async (values: string) =>
    (await post(url, `{"collections":["notes"],"unknown":[${values}]}`)).status;
  const numbers = "1.5,".repeat(400);
  assert.equal(await status(`${numbers}0`), 400);
  assert.equal(await status(`"a",${numbers}0`), 413);
  assert.equal(await status(`${numbers}"a"`), 413);
  assert.equal(await status(`${numbers}null`), 413);
  assert.equal(await status(`"\\"${",:[".repeat(1000)}"`), 400);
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

it("a body holds the budget only for the bytes it sent", async (t) => {
  const url = await serve(t, { bodyBudget: 1000 });
  const held = [hold(url, 1), hold(url, 1), hold(url, 1)];
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await post(url, JSON.stringify({ collections: ["notes"] }))).status, 200);
  await Promise.all(held.map(({ finish }) => finish()));
});

it("answers a long invalid body briefly, naming its first bad entry", async (t) => {
  const url = await serve(t, {});
  const many = <T>(value: T) => Array.from({ length: 20_000 }, () => value);
  const bodies: [object, (string | number)[]][] = [
    [{ filter: [...many({ field: "id", op: "=", value: "a" }), 0] }, ["filter", 20_000]],
    [
      { filter: [{ field: "id", op: "in", value: [...many("a"), {}] }] },
      ["filter", 0, "value", 20_000],
    ],
    [{ filter: [{ field: "id", op: "=", value: many({}) }] }, ["filter", 0, "value", 0]],
    [{ where: [...many("id=a"), 0] }, ["where", 20_000]],
    [{ like: many({ id: 0 }) }, ["like", 0]],
  ];
  for (const [body, path] of bodies) {
    const response = await post(url, JSON.stringify({ collections: ["notes"], ...body }));
    const text = await response.text();
    assert.equal(response.status, 400);
    assert.ok(text.length < 5_000, `${path}: ${text.length}`);
    const { error } = JSON.parse(text) as { error: { details: { issues: { path: unknown[] }[] } } };
    assert.deepEqual(error.details.issues[0]!.path.slice(0, path.length), path.slice(0, 4));
  }
  const fine = { filter: [{ field: "id", op: "in", value: many("a").slice(0, 5_000) }] };
  assert.equal((await post(url, JSON.stringify({ collections: ["notes"], ...fine }))).status, 200);
});

it("takes no document too large for its memory", async (t) => {
  t.mock.method(process, "constrainedMemory", () => 128 * 2 ** 20);
  const dir = await tempDir("server-memory");
  const server = await startServer({ store: { dir }, embedder: "scripted", keys });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  for (const job of [false, true]) {
    const put = async (bytes: number) => {
      const response = await fetch(`${server.url}/v1/collections/default/put`, {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
        body: JSON.stringify({ documents: [{ id: "a", markdown: "a ".repeat(bytes / 2) }], job }),
      });
      return [
        response.status,
        ((await response.json()) as { error?: { details: { limit: number } } }).error?.details
          .limit,
      ];
    };
    assert.deepEqual(await put(3 * 2 ** 20), [413, 2 * 2 ** 20]);
    assert.deepEqual(await put(1000), [job ? 202 : 200, undefined]);
  }
});

it("reads media by reference only up to the document size limit", async (t) => {
  t.mock.method(process, "constrainedMemory", () => 128 * 2 ** 20);
  const dir = await tempDir("server-reference");
  const chunk = new Uint8Array(2 ** 20);
  let sent = 0;
  // A source that has 64 MiB for any hash, and counts what is taken of it.
  const source: typeof fetch = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent >= 64 * 2 ** 20) return controller.close();
          sent += chunk.length;
          controller.enqueue(chunk);
        },
      }),
    );
  const server = await startServer({
    store: { dir },
    embedder: "scripted",
    keys,
    blobSource: { uri: "https://blobs.example/media", fetch: source },
  });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  const sha256 = "a".repeat(64);
  const view = { view: "", sha256, mediaType: "image/png" };
  const bodies = {
    put: { documents: [{ id: "a", ...view }] },
    sync: {
      documents: [{ id: "a", uri: "a", version: "1", content: { sha256: "c", views: [view] } }],
    },
  };
  for (const [op, body] of Object.entries(bodies)) {
    sent = 0;
    const response = await fetch(`${server.url}/v1/collections/default/${op}`, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 413, op);
    // The limit is 2 MiB; a stream hands over a little ahead of what is read.
    assert.ok(sent <= 8 * 2 ** 20, `${op} took ${sent} bytes`);
  }
});
