import assert from "node:assert/strict";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spokenWav } from "./helpers/wav.ts";
import { gidx } from "./helpers/gidx.ts";

async function fixture(t: TestContext) {
  const folder = await tempDir("reindex-folder");
  const state = await tempDir("reindex-state");
  t.after(() => cleanup(folder));
  t.after(() => cleanup(state));
  const calls: string[] = [];
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const server = createServer(async (req, res) => {
    const { input } = (await json(req)) as { input: string[] };
    calls.push(...input);
    if (input.some((text) => text.includes("passage"))) {
      started.resolve();
      await resume.promise;
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify({
        data: input.map((text, index) => ({
          index,
          embedding: text.includes("heron") ? [1, 0] : [0, 1],
        })),
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const next = [
    "--text-url",
    `http://127.0.0.1:${address.port}/v1`,
    "--text-model",
    "test",
    "--text-dimension",
    "2",
  ];
  const run = async (...args: string[]) => {
    const result = await gidx([
      ...args,
      "--embedder",
      "scripted",
      "--folder",
      folder,
      "--state",
      state,
    ]);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout;
  };
  const put = async (doc: unknown, ...flags: string[]) => {
    const file = join(state, "documents.json");
    await writeFile(file, JSON.stringify(doc));
    return run("put", file, ...flags);
  };
  async function during(work: () => Promise<void>) {
    const building = run("reindex", "--start", ...next);
    try {
      await Promise.race([started.promise, building.then((output) => assert.fail(output))]);
      await work();
    } finally {
      resume.resolve();
    }
    return building;
  }
  return { run, put, during, calls, next, folder };
}

test("folder reindex switch keeps searches live, syncs the folder, goes back and finishes", async (t) => {
  const { folder, run, put, during, calls, next } = await fixture(t);
  const picture = join(folder, "bridge.png");
  await writeFile(picture, "stone bridge");
  const audio = join(folder, "stream.wav");
  await writeFile(audio, spokenWav("rushing stream"));
  await writeFile(join(folder, "gone.png"), "golden gate");
  await writeFile(join(folder, "note.md"), "heron passage");
  await run("index");
  await put({ id: "agent", markdown: "lily passage" });
  await rm(join(folder, "gone.png"));
  const plan = await run("reindex", ...next);
  assert.match(plan, /0 of 5 documents/);
  assert.match(plan, /embedders in use: scripted@1, scripted-audio@1\n/);
  assert.doesNotMatch(plan, /missing:/);
  assert.match(plan, /to embed with local-endpoint: [1-9]\d* texts/);
  const hit = async (word: string, ...flags: string[]) =>
    JSON.parse(await run("find", word, "--json", ...flags)).hits[0];
  assert.equal((await hit("heron")).id, "note.md");
  const result = await during(async () => {
    assert.equal((await hit("heron")).id, "note.md");
    assert.match(
      await run("reindex", "--start", ...next),
      /build is under way[\s\S]*0 of 5 documents/,
    );
  });
  assert.match(result, /building, 5 of 5 documents/);
  assert.match(result, /searches use the new table, 4 of 4 documents/);
  assert.deepEqual(calls.filter((s) => s.includes("passage")).sort(), [
    "agent\nlily passage",
    "note.md\nheron passage",
  ]);
  const found = await hit("heron", ...next);
  assert.equal(found.id, "note.md");
  assert.ok(found.signals.some((s: { space: string }) => s.space === "local-endpoint"));
  assert.equal((await hit("lily", ...next)).id, "agent");
  assert.equal(
    JSON.parse(await run("find", "--like", picture, "--json", ...next)).hits[0].id,
    "bridge.png",
  );
  assert.equal(
    JSON.parse(await run("find", "--like", audio, "--json", ...next)).hits[0].id,
    "stream.wav",
  );
  assert.match(await run("reindex", "--back"), /searches use the new table/);
  assert.equal((await hit("heron")).id, "note.md");
  assert.match(await run("reindex", "--finish"), /reindex: not started/);
  const finished = JSON.parse(await run("reindex", "--json", ...next));
  assert.equal(finished.state, "none");
  assert.equal(finished.documents, 4);
});

test("folder reindex missing pushed PNG waits for a resend or explicit switch", async (t) => {
  const { run, put, next, folder } = await fixture(t);
  await writeFile(join(folder, "note.md"), "lilies");
  await run("index");
  const png = {
    id: "pushed",
    mediaType: "image/png",
    bytes:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
  };
  await put(png);
  assert.match(await run("reindex", ...next), /missing: 1 documents.*pushed/);
  const result = await run("reindex", "--start", ...next);
  assert.match(result, /waiting for documents/);
  assert.match(result, /missing: 1 documents.*pushed/);
  assert.match(result, /gidx put.*gidx index --feed.*gidx index --url-file/);
  assert.match(await run("reindex", "--switch", ...next), /searches use the new table/);
  const example = join(folder, "example.png");
  await writeFile(example, Buffer.from(png.bytes, "base64"));
  const like = async () => JSON.parse(await run("find", "--like", example, "--json", ...next)).hits;
  assert.deepEqual(await like(), []);
  assert.match(await put(png, ...next), /1 written/);
  assert.equal((await like())[0].id, "pushed");
});

test("folder reindex interrupt commits the current batch and resumes once per passage", async (t) => {
  const { run, put, next, during, calls } = await fixture(t);
  const docs = Array.from({ length: 35 }, (_, i) => ({
    id: `note-${i}`,
    markdown: `passage number ${i}`,
  }));
  await put(docs);
  const stopped = await during(async () => {
    process.emit("SIGINT", "SIGINT");
  });
  assert.match(stopped, /building, 32 of 35 documents/);
  assert.equal(calls.filter((s) => s.includes("passage")).length, 32);
  assert.match(await run("reindex", "--start", ...next), /searches use the new table/);
  assert.deepEqual(
    calls.filter((s) => s.includes("passage")).sort(),
    docs.map((d) => d.id + "\n" + d.markdown).sort(),
  );
});
