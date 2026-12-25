import assert from "node:assert/strict";
import { rename } from "node:fs/promises";
import { test, type TestContext } from "node:test";
import { main } from "../src/cli.ts";
import { lazyEmbedder, lazySpeech } from "../src/lazy-model.ts";
import { LocalIndex } from "../src/local.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST } from "../src/model-manifest.ts";
import { openClient } from "./helpers/client.ts";
import { defaultSpeechModel } from "@clockgrove/groveconvert/media";
import { speechModel } from "../src/speech.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { closeIndex, openSurfaceIndex } from "../src/surface.ts";
import { bearer as key, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const keyVariable = "GROVEINDEX_WARM_TEST_KEY";

process.env[keyVariable] = key;
const headers = { authorization: `Bearer ${key}` };

async function serve(t: TestContext) {
  const dir = await tempDir("warm-server");
  const load = t.mock.fn(async () => new ScriptedEmbedder());
  const speech = t.mock.fn(async () => new ScriptedTranscriber());
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: lazyEmbedder(MODEL_MANIFEST, "image", load),
    spaces: [lazyEmbedder(CLAP_MANIFEST, "audio", load)],
    transcriber: lazySpeech(speechModel(defaultSpeechModel), speech),
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir, dir + "-moved");
  });
  const remote = await openClient({ url: server.url, keyVariable });
  return { dir, index, load, speech, remote, url: server.url };
}

test("authenticated CLI and remote warm load both spaces once and public probes follow live state", async (t) => {
  const { dir, load, speech, remote, url } = await serve(t);
  async function probe(path: string, status: number, why?: string) {
    const response = await fetch(url + path);
    assert.equal(response.status, status);
    const text = await response.text();
    if (why)
      assert.deepEqual(JSON.parse(text).error, {
        code: "unavailable",
        message: `${why} The log says more.`,
        details: {},
      });
    else assert.equal(text, "");
  }
  await probe("/healthz", 200);
  await probe("/readyz", 503, "The models are not loaded yet.");
  assert.equal((await fetch(url + "/v1/collections/default/warm", { method: "POST" })).status, 401);
  assert.equal(load.mock.callCount(), 0);
  let output = "";
  assert.equal(
    await main(["--server", url, "--server-key-env", keyVariable, "warm", "--json"], {
      stdout: (s) => {
        output += s;
      },
      stderr: (s) => assert.fail(s),
    }),
    0,
  );
  assert.deepEqual(JSON.parse(output), {});
  assert.equal(load.mock.callCount(), 2);
  await probe("/readyz", 200);
  assert.deepEqual(await remote.warm({ deadlineMs: 5000 }), {});
  assert.equal(load.mock.callCount(), 2);
  assert.equal(speech.mock.callCount(), 0);
  await rename(dir, dir + "-moved");
  await probe("/readyz", 503, "The index cannot be read where it is kept.");
  await probe("/healthz", 200);
});

test("wire deadlines reject slow work without returning a partial result", async (t) => {
  const { index, url } = await serve(t);
  let stopped = false;
  t.mock.method(index, "find", async ({ signal }: { signal: AbortSignal }) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => {
        stopped = true;
        resolve();
      }),
    );
    return { hits: [{ id: "partial" }] };
  });
  const response = await fetch(url + "/v1/collections/default/find", {
    method: "POST",
    headers,
    body: JSON.stringify({ words: "query", deadlineMs: 50 }),
  });
  assert.equal(response.status, 504);
  const body = (await response.json()) as { error: { code: string } };
  assert.deepEqual(Object.keys(body), ["error"]);
  assert.equal(body.error.code, "deadline_exceeded");
  assert.equal(stopped, true);
  for (const path of ["/v1/collections", "/v1/capabilities"]) {
    assert.equal((await fetch(url + path + "?deadlineMs=0", { headers })).status, 504);
    assert.equal((await fetch(url + path + "?deadlineMs=-1", { headers })).status, 400);
  }
});

test("aborting a remote read disconnects the HTTP request and cancels work on the server", {
  timeout: 5000,
}, async (t) => {
  const { index, remote } = await serve(t);
  const started = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  t.mock.method(index, "collections", async ({ signal }: { signal: AbortSignal }) => {
    signal.addEventListener("abort", () => stopped.resolve());
    started.resolve();
    await stopped.promise;
    return [];
  });
  const controller = new AbortController();
  const result = remote.collections({ signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(result, { code: "deadline_exceeded" });
  await stopped.promise;
});

test("a server is ready before what embeds pictures and sound is loaded, and loads the text model first", async (t) => {
  const dir = await tempDir("warm-words");
  const order: string[] = [];
  const media = Promise.withResolvers<void>();
  const model = (name: string) => {
    let loaded = false;
    return {
      id: name,
      ready: () => loaded,
      warm: async () => {
        order.push(name);
        loaded = true;
      },
      warmMedia: async () => {
        order.push(`${name} media`);
        media.resolve();
        await new Promise(() => {});
      },
    };
  };
  const text = {
    ...model("text"),
    passageModel: { window: 100, count: (words: string) => words.length },
  };
  const index = await LocalIndex.open({
    dir,
    fields: {},
    embedder: Object.assign(new ScriptedEmbedder(), model("pictures")),
    spaces: [Object.assign(new ScriptedEmbedder(), text)],
  });
  const server = await startServer({ indexes: [index], keys });
  t.after(async () => {
    await server.close();
    await index.close();
    await cleanup(dir);
  });
  await server.warm();
  assert.equal((await fetch(server.url + "/readyz")).status, 200);
  await media.promise;
  assert.deepEqual(order, ["text", "pictures", "pictures media"]);
});

test("a server with no store is live but unready", async (t) => {
  const server = await startServer({ indexes: [], keys });
  t.after(() => server.close());
  assert.equal((await fetch(server.url + "/healthz")).status, 200);
  assert.equal((await fetch(server.url + "/readyz")).status, 503);
});

test("a server's models begin to load while its store opens, and a folder's only when asked", async (t) => {
  const dir = await tempDir("warm-beside");
  t.after(() => cleanup(dir));
  const order: string[] = [];
  const embedder = Object.assign(new ScriptedEmbedder(), {
    warm: async () => void order.push("load"),
  });
  // No model is installed here, so only this one can load.
  const o = { folder: dir, index: dir, models: dir, embedder };
  const served = await openSurfaceIndex(o, { store: { dir } });
  order.push("open");
  await closeIndex(served);
  assert.deepEqual(order, ["load", "open"]);
  await closeIndex(await openSurfaceIndex(o));
  assert.deepEqual(order, ["load", "open"]);
});
