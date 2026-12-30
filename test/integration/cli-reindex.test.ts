import assert from "node:assert/strict";
import { once } from "node:events";
import { rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { json } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { Ledger } from "../../src/ledger.ts";
import type { ReindexDetails } from "../../src/reindex.ts";
import { reindexFolder } from "../../src/folder-reindex.ts";
import { LocalIndex } from "../../src/local.ts";
import { localTextEmbedder } from "../../src/local-endpoint.ts";
import { indexFolder, SURFACE_FIELDS } from "../../src/surface.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";
import { gidx } from "../helpers/gidx.ts";

async function fixture(t: TestContext, onInput?: (input: string[]) => void) {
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
    onInput?.(input);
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
  return { run, put, during, calls, next, folder, state };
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
  await writeFile(join(folder, "note.md"), "unsaved edit");
  const wrong = await gidx([
    "reindex",
    "--folder",
    folder,
    "--embedder",
    "scripted",
    "--back",
    ...next,
  ]);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /embedder options/);
  assert.doesNotMatch(wrong.stderr, /GROVEINDEX_NEXT/);
  assert.match(await run("reindex", "--back"), /searches use the new table/);
  assert.equal((await hit("heron")).id, "note.md");
  const finish = await run("reindex", "--finish");
  assert.match(finish, /reindex: not started/);
  assert.doesNotMatch(finish, /--next-embedder/);
  const finished = JSON.parse(await run("reindex", "--json", ...next));
  assert.equal(finished.state, "none");
  assert.equal(finished.documents, 4);
});

const png = {
  id: "pushed",
  mediaType: "image/png",
  bytes:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
};

test("folder reindex missing pushed PNG waits for a resend or explicit switch", async (t) => {
  const { run, put, next, folder } = await fixture(t);
  await writeFile(join(folder, "note.md"), "lilies");
  await run("index");
  await put(png);
  assert.match(await run("reindex", ...next), /missing: 1 documents.*pushed/);
  const result = await run("reindex", "--start", ...next);
  assert.match(result, /waiting for documents/);
  assert.match(result, /missing: 1 documents.*pushed/);
  assert.match(result, /gidx put.*gidx index --feed.*gidx index --url-file/);
  assert.match(await run("reindex", "--cancel"), /not started/);
  assert.match(await run("reindex", "--start", ...next), /waiting for documents/);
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

test("folder reindex masks changed text and honors converter selection", async (t) => {
  const { folder, run, calls, next, state } = await fixture(t);
  const note = join(folder, "note.md");
  await writeFile(note, "initial");
  await run("index", "--remove-secrets");
  const scan = join(folder, "scan.pdf");
  await writeFile(scan, "%PDF-1.4\n");
  const denied = await gidx([
    "reindex",
    "--start",
    "--folder",
    folder,
    "--embedder",
    "scripted",
    ...next,
    "--state",
    state,
    "--convert-with",
    "mistral-ocr",
  ]);
  assert.equal(denied.code, 1);
  assert.match(denied.stderr, /--allow-retention/);
  await rm(scan);
  const sample = "ghp_" + "aB2".repeat(12);
  await writeFile(note, "heron " + sample);
  await run("reindex", "--start", "--remove-secrets", ...next);
  assert.ok(calls.some((text) => text.includes("heron [secret]")));
  assert.ok(!calls.some((text) => text.includes(sample)));
  const result = await run("get", "note.md", "--text", "--json", ...next);
  assert.match(result, /\[secret\]/);
  assert.ok(!result.includes(sample));
});

test("folder reindex drops a hosted space without resending an unchanged transcript", async (t) => {
  const { folder, run } = await fixture(t);
  const audio = join(folder, "stream.wav");
  await writeFile(audio, spokenWav("rushing stream"));
  const previous = process.env.GIDX_TEST_SPACE_KEY;
  process.env.GIDX_TEST_SPACE_KEY = "fixture";
  t.after(() => {
    if (previous === undefined) delete process.env.GIDX_TEST_SPACE_KEY;
    else process.env.GIDX_TEST_SPACE_KEY = previous;
  });
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: unknown, init: RequestInit) => {
    const { input } = JSON.parse(String(init.body));
    const texts: string[] = Array.isArray(input) ? input : [input];
    sent.push(...texts);
    return Response.json({
      data: texts.map((_, index) => ({ index, embedding: Array(3072).fill(1) })),
      usage: { prompt_tokens: 1, total_tokens: 1 },
    });
  });
  await run(
    "index",
    "--allow-retention",
    "--space",
    "openai/openai/text-embedding-3-large",
    "--space-key-env",
    "GIDX_TEST_SPACE_KEY",
  );
  assert.ok(sent.some((text) => text.includes("rushing stream")));
  sent.length = 0;
  assert.match(await run("reindex", "--start"), /searches use the new table/);
  assert.deepEqual(sent, []);
  assert.equal(JSON.parse(await run("find", "--like", audio, "--json")).hits[0].id, "stream.wav");
});

test("folder reindex missing status across endpoint changes excludes folder edits", async (t) => {
  const { folder, run, put, next } = await fixture(t);
  const replacement = await fixture(t);
  const edit = join(folder, "edit.png");
  const unchanged = join(folder, "bridge.png");
  await writeFile(edit, "before");
  await writeFile(unchanged, "stone bridge");
  await writeFile(join(folder, "stream.wav"), spokenWav("rushing stream"));
  await run("index", ...next);
  await put(png, ...next);
  await writeFile(edit, "edited picture");
  for (const flags of [["--start"], []]) {
    const status = JSON.parse(await run("reindex", ...flags, "--json", ...replacement.next));
    assert.deepEqual(status.missing, { documents: 1, ids: ["pushed"] });
  }
  const like = async (...flags: string[]) =>
    JSON.parse(await run("find", "--like", unchanged, "--json", ...flags)).hits[0].id;
  assert.equal(await like(...next), "bridge.png");
  assert.match(
    await run("reindex", "--switch", ...replacement.next),
    /searches use the new table, syncing folder edits/,
  );
  assert.equal(await like(...replacement.next), "bridge.png");
});

test("folder reindex changes endpoints when a transcriber becomes available", async (t) => {
  const { folder, state, run, next, calls } = await fixture(t);
  const replacement = await fixture(t);
  await writeFile(join(folder, "stream.wav"), spokenWav("rushing stream"));
  const index = await LocalIndex.open({
    dir: join(folder, ".gidx"),
    collection: "default",
    fields: SURFACE_FIELDS,
    embedder: new ScriptedEmbedder(),
    spaces: [
      new ScriptedAudioEmbedder(),
      await localTextEmbedder({ baseUrl: next[1]!, model: "test", dimension: 2 }),
    ],
  });
  try {
    await indexFolder(index, folder, { state });
  } finally {
    await index.close();
  }
  calls.length = 0;
  assert.match(
    await run("reindex", "--start", ...replacement.next),
    /searches use the new table, syncing folder edits/,
  );
  assert.deepEqual(calls, []);
  assert.ok(replacement.calls.some((text) => text.includes("rushing stream")));
  assert.equal(
    JSON.parse(await run("find", "rushing", "--json", ...replacement.next)).hits[0].id,
    "stream.wav",
  );
});

test("folder reindex interrupt during media sync keeps the old endpoint searchable", async (t) => {
  const { folder, state, run, next } = await fixture(t);
  const replacement = await fixture(t);
  const images = Array.from({ length: 6 }, (_, i) => "bridge " + i);
  for (const [i, text] of images.entries()) await writeFile(join(folder, i + ".png"), text);
  await writeFile(join(folder, "note.md"), "heron");
  await run("index", ...next);
  const seen: string[] = [];
  const embedder = Object.assign(new ScriptedEmbedder(), { id: "incoming" });
  const embed = embedder.embedImages.bind(embedder);
  embedder.embedImages = async (batch) => {
    for (const image of batch) {
      const text = Buffer.from(image).toString();
      if (!images.includes(text)) continue;
      seen.push(text);
      if (seen.length === 1) process.emit("SIGINT", "SIGINT");
    }
    return embed(batch);
  };
  const start = () =>
    reindexFolder(
      {
        folder,
        state,
        embedder,
        textEndpoint: { baseUrl: replacement.next[1]!, model: "test", dimension: 2 },
      },
      "start",
      () => {},
    );
  const stopped = await start();
  assert.equal(seen.length, 1);
  assert.equal(stopped.state, "building");
  assert.equal(stopped.missing, undefined);
  assert.equal(JSON.parse(await run("find", "heron", "--json", ...next)).hits[0].id, "note.md");
  assert.equal((await start()).state, "switched");
  assert.deepEqual(seen.sort(), images);
});

test("folder reindex interrupt stops queued edits and joins remaining jobs on resume", async (t) => {
  const { folder, run, next } = await fixture(t);
  let interrupted = false;
  const replacement = await fixture(t, (input) => {
    if (!interrupted && input.some((text) => text.includes("added note"))) {
      interrupted = true;
      process.emit("SIGINT", "SIGINT");
    }
  });
  await writeFile(join(folder, "first.md"), "first");
  await run("index", ...next);
  const notes = Array.from({ length: 12 }, (_, i) => "added note " + i);
  for (const [i, text] of notes.entries()) await writeFile(join(folder, i + ".md"), text);
  const start = () => run("reindex", "--start", ...replacement.next);
  const sent = () => replacement.calls.filter((text) => text.includes("added note"));
  assert.match(await start(), /sync pending/);
  assert.equal(sent().length, 1);
  assert.doesNotMatch(await start(), /sync pending/);
  assert.deepEqual(sent().sort(), notes.map((text, i) => i + ".md\n" + text).sort());
});

test("folder reindex changes endpoints with edits and recovers a switched job", async (t) => {
  const { folder, run, next, calls } = await fixture(t);
  const replacement = await fixture(t);
  await writeFile(join(folder, "note.md"), "first");
  await run("index", ...next);
  calls.length = 0;
  await writeFile(join(folder, "note.md"), "edited heron");
  assert.match(await run("reindex", "--start", ...replacement.next), /searches use the new table/);
  assert.deepEqual(calls, []);
  assert.ok(replacement.calls.some((text) => text.includes("edited heron")));
  const ledger = new Ledger(join(folder, ".gidx"));
  try {
    const job = ledger.reindexing<ReindexDetails>()!;
    job.details.reindex.open = true;
    job.details.reindex.syncPending = true;
    ledger.describe(job.job, job.details);
  } finally {
    ledger.close();
  }
  await writeFile(join(folder, "note.md"), "recovered edit");
  assert.match(await run("reindex", "--start", ...replacement.next), /searches use the new table/);
  assert.ok(replacement.calls.some((text) => text.includes("recovered edit")));
  assert.match(await run("reindex", "--finish"), /not started/);
});

test("folder reindex interrupt during endpoint edits keeps media and reports pending sync on resume", async (t) => {
  const { folder, run, next, calls } = await fixture(t);
  const replacement = await fixture(t, (input) => {
    if (input.some((text) => text.includes("interrupt here"))) process.emit("SIGINT", "SIGINT");
  });
  const note = join(folder, "note.md");
  const picture = join(folder, "bridge.png");
  await writeFile(picture, "stone bridge");
  await writeFile(note, "first");
  await run("index", ...next);
  calls.length = 0;
  const target = replacement.next;
  const plan = JSON.parse(await run("reindex", "--json", ...target));
  await writeFile(note, "interrupt here once");
  const stopped = JSON.parse(await run("reindex", "--start", "--json", ...target));
  assert.equal(stopped.syncPending, true);
  assert.deepEqual(stopped.from, plan.to);
  assert.deepEqual(calls, []);
  assert.equal(
    JSON.parse(await run("find", "--like", picture, "--json", ...target)).hits[0].id,
    "bridge.png",
  );
  assert.match(await run("reindex", ...target), /sync pending.*gidx reindex --start/);
  const finish = await gidx(["reindex", "--folder", folder, "--finish"]);
  assert.equal(finish.code, 1);
  assert.match(finish.stderr, /gidx reindex --start/);
  await writeFile(note, "interrupt here twice");
  assert.match(await run("reindex", "--start", ...target), /sync pending.*gidx reindex --start/);
  assert.equal(JSON.parse(await run("reindex", "--json", ...target)).syncPending, true);
  await writeFile(note, "last edit");
  await run("index", ...target);
  assert.ok(replacement.calls.some((text) => text.includes("last edit")));
  assert.doesNotMatch(await run("reindex", "--start", ...target), /sync pending/);
  assert.match(await run("reindex", "--finish"), /not started/);
});

test("folder reindex lets index recover unchanged missing media while sync is pending", async (t) => {
  const { folder, state, run, next } = await fixture(t);
  const replacement = await fixture(t);
  const picture = join(folder, "gate.png");
  const held = join(state, "gate.png");
  await writeFile(picture, "golden gate");
  await run("index", ...next);
  await rename(picture, held);
  await writeFile(picture, "replacement picture");
  const result = await reindexFolder(
    {
      folder,
      state,
      embedder: "scripted",
      textEndpoint: { baseUrl: replacement.next[1]!, model: "test", dimension: 2 },
    },
    "start",
    (line) => {
      if (line.includes("searches use the new table")) process.emit("SIGINT", "SIGINT");
    },
  );
  assert.equal(result.syncPending, true);
  // Restore the exact version held by the old table, including its timestamp.
  await rename(held, picture);
  const like = async () =>
    JSON.parse(await run("find", "--like", picture, "--json", ...replacement.next)).hits;
  assert.deepEqual(await like(), []);
  assert.match(await run("index", ...replacement.next), /1 written/);
  assert.equal((await like())[0].id, "gate.png");
});

test("folder reindex plans new image work and carries other collections' vectors", async (t) => {
  const { folder, run, next } = await fixture(t);
  const picture = join(folder, "gate.png");
  await writeFile(picture, "golden gate");
  await run("index", "--collection", "b");
  const plan = await reindexFolder(
    { folder, collection: "b", embedder: Object.assign(new ScriptedEmbedder(), { id: "other" }) },
    undefined,
    () => {},
  );
  assert.ok("spaces" in plan);
  assert.equal(plan.missing, undefined);
  assert.equal(plan.spaces.find((space) => space.space === "other")?.images, 1);
  await rm(picture);
  await writeFile(join(folder, "note.md"), "heron");
  await run("index", "--collection", "a");
  assert.match(
    await run("reindex", "--start", "--collection", "a", ...next),
    /searches use the new table/,
  );
  await writeFile(picture, "golden gate");
  const found = JSON.parse(
    await run("find", "--like", picture, "--collection", "b", "--json", ...next),
  );
  assert.equal(found.hits[0].id, "gate.png");
});
