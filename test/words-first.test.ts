import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { GroveIndexError } from "../src/errors.ts";
import { vectorColumn } from "../src/lance-store/layout.ts";
import { LocalIndex, type LocalIndexOptions } from "../src/local.ts";
import { waitForJob } from "../src/portable.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import { FolderSaves } from "../src/step.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { PNG } from "./helpers/hosted.ts";
import { until, within } from "./helpers/until.ts";
import { spokenWav } from "./helpers/wav.ts";

const note = (id: string, markdown: string) => ({
  id,
  markdown,
  uri: `doc://${id}`,
  fields: { shelf: "oak", size: 3 },
});
const documents = Array.from({ length: 300 }, (_, i) => note(`doc${i}`, `lantern${i}`));
const ids = documents.map((d) => d.id);

class Recording extends ScriptedEmbedder {
  calls: string[][] = [];
  answer = async (_texts: string[]) => {};
  embedQueries(words: string[]) {
    return super.embedTexts(words);
  }
  override async embedTexts(texts: string[]) {
    this.calls.push([...texts]);
    await this.answer(texts);
    return super.embedTexts(texts);
  }
}

async function folder(t: TestContext, options: Partial<LocalIndexOptions> = {}, passages = false) {
  const dir = await tempDir("words-first");
  cleanupLast(t, dir);
  const model = new Recording();
  if (passages)
    Object.assign(model, { passageModel: { window: 512, count: (text: string) => text.length } });
  const open = () =>
    LocalIndex.open({
      dir,
      fields: { shelf: "string", size: "number" },
      embedder: model,
      ...options,
    });
  const index = await open();
  const hold = Promise.withResolvers<void>();
  model.answer = () => hold.promise;
  t.after(async () => {
    hold.resolve();
    await index.close();
  });
  const store = index.lanceStore!;
  const table = (await store["table"](store.documentsTable, "write"))!;
  const version = async () => {
    await table.checkoutLatest();
    return table.version();
  };
  // Measure document commits after the empty table has its scalar and full-text indexes.
  await store["beforeRows"](table, await store.ledger(true));
  const before = await version();
  const rows = async (where = "_row = 'part'") => {
    await table.checkoutLatest();
    return table.query().where(where).toArray();
  };
  const vector = vectorColumn(model.id);
  return {
    dir,
    index,
    model,
    open,
    store,
    rows,
    vector,
    release: hold.resolve,
    commits: async () => (await version()) - before,
  };
}

async function wordsOnly(index: LocalIndex, job: string, count = 1) {
  const end = performance.now() + 60_000;
  for (;;) {
    const state = await index.job(job);
    assert.equal(state.outcome, "running");
    if (state.wordsOnly === count) return;
    assert.ok(
      performance.now() < end,
      `wanted ${count} words-only documents, got ${state.wordsOnly}`,
    );
    await setImmediate();
  }
}

async function backlog(t: TestContext) {
  const f = await folder(t);
  const { job } = await f.index.submit({ documents });
  await wordsOnly(f.index, job, 300);
  await until(async () => f.model.calls.length > 0);
  return { ...f, job };
}

for (const entry of [1, 2]) {
  test(`entry ${entry} words are searchable across ${entry === 1 ? 1 : 300} jobs while embedding waits`, async (t) => {
    const { index, commits, model } = await folder(t);
    const submitted = [];
    for (const batch of entry === 1 ? [documents] : documents.map((d) => [d])) {
      submitted.push(await index.submit({ documents: batch }));
    }
    for (const { job, total } of submitted) await wordsOnly(index, job, total);
    assert.ok((await commits()) <= 5);
    assert.deepEqual(await index.heldDocuments({ ids }), { ids, queued: [] });
    for (const { id, markdown: words } of documents) {
      assert.equal((await index.find({ words, mode: "keyword" })).hits[0]?.id, id);
      const hit = (await index.find({ words })).hits[0];
      assert.equal(hit?.id, id);
      assert.deepEqual(
        hit.signals.map((s) => s.signal),
        ["words-fulltext"],
      );
    }
    assert.ok(model.calls.length > 0);
    let owed = 0;
    for (const { job } of submitted) {
      const state = await index.job(job);
      assert.notEqual(state.outcome, "committed");
      owed += state.wordsOnly ?? 0;
    }
    assert.equal(owed, 300);
  });
}

test("entry 3 every submitted text is embedded once and found by vector", async (t) => {
  const { index, model, job, release } = await backlog(t);
  release();
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  assert.deepEqual(
    model.calls
      .flat()
      .map((s) => s.trim())
      .sort(),
    documents.map((d) => d.markdown).sort(),
  );
  for (const { id, markdown: words } of documents) {
    const hit = (await index.find({ words })).hits.find((h) => h.id === id);
    assert.ok(
      hit?.signals.some((s) => s.signal === "words-text"),
      id,
    );
  }
});

const titled = note(
  "guide",
  "---\ntitle: Almanac\n---\n\n# Summer\n\n## Orchard\n\nGather apples.",
);
for (const entry of [4, 8]) {
  test(`entry ${entry} submitted passages keep their context and only vectors change`, async (t) => {
    const { index, model, release, rows, vector } = await folder(t, {}, true);
    if (entry === 4) {
      await index.submit({ documents: note("hold", "holding") });
      await until(async () => model.calls.length === 1);
      model.calls = [];
    }
    const { job } = await index.submit({ documents: titled });
    await wordsOnly(index, job);
    const snapshot = async () =>
      (await rows("path = 'guide'"))
        .map((r) => ({
          key: r.key,
          text: r.text,
          uri: r.uri,
          shelf: r.shelf,
          size: r.size,
          seq: r._seq,
          vector: r[vector] ? Array.from(r[vector]) : null,
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
    const initial = await snapshot();
    assert.ok(
      initial.some((r) => r.text && r.shelf === "oak" && r.size === 3 && r.uri === titled.uri),
    );
    assert.ok(initial.some((r) => r.seq > 0));
    assert.ok(initial.every((r) => r.vector === null));
    release();
    assert.equal((await waitForJob(index, job)).outcome, "committed");
    const final = await snapshot();
    assert.deepEqual(
      final.map((r) => ({ ...r, vector: null })),
      initial,
    );
    const vectors = final.flatMap((r) => (r.vector ? [r.vector] : []));
    assert.ok(vectors.length);
    if (entry === 4) {
      const direct = await folder(t, {}, true);
      direct.release();
      await direct.index.put(titled);
      assert.deepEqual(model.calls.flat(), direct.model.calls.flat());
      for (const label of ["Almanac", "Summer", "Orchard"])
        assert.ok(model.calls.flat().join(" ").includes(label), label);
      const parts = (await direct.rows())
        .filter((r) => r[vector])
        .sort((a, b) => a.key.localeCompare(b.key));
      assert.deepEqual(
        vectors,
        parts.map((r) => Array.from(r[vector])),
      );
    }
  });
}

test("entry 5 newer submissions receive vectors first", async (t) => {
  const { index, model, release } = await folder(t);
  const submit = (word: string) => index.submit({ documents: note(word, word) });
  const one = await submit("first");
  await until(async () => model.calls.length === 1);
  const two = await submit("second");
  const three = await submit("third");
  await wordsOnly(index, three.job);
  release();
  for (const { job } of [one, two, three])
    assert.equal((await waitForJob(index, job)).outcome, "committed");
  assert.deepEqual(
    model.calls.flat().map((s) => s.trim()),
    ["first", "third", "second"],
  );
});

test("entry 6 a new submission reaches one of the next two calls", async (t) => {
  const { index, model, release } = await backlog(t);
  const next = model.calls.length;
  const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  model.answer = () => gates[model.calls.length - next - 1]?.promise ?? Promise.resolve();
  try {
    const { job } = await index.submit({ documents: note("late", "wildflower") });
    await wordsOnly(index, job);
    release();
    for (const [i, gate] of gates.entries()) {
      await until(async () => model.calls.length > next + i);
      if (model.calls[next + i]!.some((s) => s.includes("wildflower"))) return;
      gate.resolve();
    }
    assert.fail("neither call included the new document");
  } finally {
    for (const gate of gates) gate.resolve();
  }
});

for (const entry of [7, 14]) {
  test(`entry ${entry} ${entry === 7 ? "submit" : "put"} saves an immediately embedded document in one commit`, async (t) => {
    const { index, release, commits, rows, vector } = await folder(t);
    release();
    if (entry === 7) {
      const { job } = await index.submit({ documents: titled });
      assert.equal((await waitForJob(index, job)).outcome, "committed");
    } else await index.put(titled);
    assert.equal(await commits(), 1);
    assert.ok((await rows()).some((r) => r[vector]));
  });
}

test("a submission taken as a cancelled batch finishes gets its own embedding turn", async (t) => {
  const { index, model, store, release, commits } = await folder(t);
  const first = await index.submit({ documents: note("first", "first") });
  await until(async () => model.calls.length > 0);
  await index.controlJob(first.job, "cancel");

  // Finish the cancelled request during the next take. Its cache flush needs the
  // step lock held by that take, so the two passes overlap deterministically.
  const cache = t.mock.method(
    FolderSaves.prototype as unknown as { cacheMade: () => Promise<void> },
    "cacheMade",
  );
  const held = store.heldDocuments.bind(store);
  t.mock.method(store, "heldDocuments", async (tree: string, paths: string[]) => {
    if (paths.includes("next")) {
      release();
      await until(async () => cache.mock.callCount() > 0);
    }
    return held(tree, paths);
  });
  const next = await index.submit({ documents: note("next", "next") });
  assert.equal((await waitForJob(index, next.job)).outcome, "committed");
  assert.equal(await commits(), 1);
});

for (const all of [false, true]) {
  test(`entry 9 remove ${all ? "all" : "100"} while vectors wait`, async (t) => {
    const { dir, index, job, release, rows, vector } = await backlog(t);
    const count = all ? 300 : 100;
    assert.equal((await index.remove(all ? { all: true } : ids.slice(0, count))).removed, count);
    release();
    const done = await waitForJob(index, job);
    assert.equal(done.wordsOnly ?? 0, 0);
    await index.finishRemoval({ now: true });
    assert.equal((await index.status()).removal?.complete, true);
    const remaining = new Set(ids.slice(count));
    const records = await rows("_row IN ('part','document')");
    for (const r of records) assert.ok(remaining.has(r.path), r.path);
    assert.deepEqual(new Set(records.filter((r) => r[vector]).map((r) => r.path)), remaining);
    const files = await readdir(join(dir, "queue"), { recursive: true, withFileTypes: true }).catch(
      (error) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    assert.deepEqual(
      files.filter((f) => f.isFile()),
      [],
    );
  });
}

test("entry 9 patch and optimize preserve fields and rows across vector writes", async (t) => {
  const { index, store, job, release, rows, vector } = await backlog(t);
  assert.equal((await index.patch("doc299", { shelf: "pine" })).patched, 1);
  const before = (await rows()).length;
  await store.optimize();
  release();
  await waitForJob(index, job);
  const after = await rows();
  assert.equal(after.length, before);
  assert.deepEqual(new Set(after.filter((r) => r[vector]).map((r) => r.id)), new Set(ids));
  assert.equal(after.find((r) => r.id === "doc299")?.shelf, "pine");
});

test("a put takes the step between two vector rows of a running job", async (t) => {
  const { index, store, release } = await folder(t);
  release();
  const first = Promise.withResolvers<void>();
  const taking = Promise.withResolvers<void>();
  const steps = FolderSaves.prototype as unknown as {
    cache: FolderSaves["cache"];
    vectors: FolderSaves["vectors"];
  };
  const vectors = t.mock.method(steps, "vectors");
  const cache = steps.cache;
  t.mock.method(
    steps,
    "cache",
    async function (this: FolderSaves, ...args: Parameters<typeof cache>) {
      await cache.apply(this, args);
      first.resolve();
      await taking.promise;
    },
  );

  // Resume the vector pass while the put holds the step for its read.
  // Give the pass a full turn to start row two if it skips the queue.
  let rowsDuringTake: number | undefined;
  const held = store.heldDocuments.bind(store);
  t.mock.method(store, "heldDocuments", async (tree: string, paths: string[]) => {
    if (rowsDuringTake === undefined && paths.includes("direct")) {
      taking.resolve();
      await setImmediate();
      rowsDuringTake = vectors.mock.callCount();
    }
    return held(tree, paths);
  });
  const { job } = await index.submit({ documents: documents.slice(0, 2) });
  try {
    await within(first.promise, "first vector row");
    await within(index.put(note("direct", "replacement")), "direct put");
  } finally {
    taking.resolve();
  }
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  assert.equal(vectors.mock.callCount(), 2);
  assert.equal(rowsDuringTake, 1);
});

for (const id of ["doc299", "other"]) {
  test(`entry 9 put ${id} goes ahead of waiting jobs and retains its vectors`, async (t) => {
    const { index, job, model, release, rows, vector } = await backlog(t);
    const next = model.calls.length;
    model.answer = async (texts) => {
      if (!texts.some((s) => s.includes("replacement"))) assert.fail("backlog ran before put");
    };
    await within(index.put(note(id, "replacement")), "put during backlog");
    assert.ok(model.calls[next]?.some((s) => s.includes("replacement")));
    model.answer = async () => {};
    release();
    await waitForJob(index, job);
    const parts = await rows(`_row = 'part' AND id = '${id}'`);
    assert.equal(parts.length, 2);
    const [expected] = await model.embedQueries(["replacement"]);
    for (const part of parts) {
      assert.equal(part.text.trim(), "replacement");
      assert.deepEqual(Array.from(part[vector]), Array.from(expected!));
    }
  });
}

test("entry 10 a reopened folder reuses converted passages and cached vectors", async (t) => {
  const { index, open, model, release } = await folder(t);
  const blocked = model.answer;
  model.answer = async () => {};
  await index.put(note("seed", "cached"));
  model.calls = [];
  model.answer = blocked;
  const converter = t.mock.method(
    FolderSaves.prototype as unknown as { convert: () => Promise<unknown> },
    "convert",
  );
  const { job } = await index.submit({
    documents: [note("one", "cached"), ...documents],
  });
  await until(async () => model.calls.length > 0);
  await until(async () => ((await index.job(job)).wordsOnly ?? 0) >= documents.length);
  assert.equal(converter.mock.callCount(), documents.length + 1);
  const closing = (await index.queue()).cut();
  release();
  await closing;
  await index.close();
  const reopened = await open();
  try {
    assert.ok(((await reopened.job(job, { start: false })).wordsOnly ?? 0) > 0);
    assert.equal((await waitForJob(reopened, job)).outcome, "committed");
    assert.equal(converter.mock.callCount(), documents.length + 1);
    assert.deepEqual(
      model.calls.flat().filter((s) => s.trim() === "cached"),
      [],
    );
  } finally {
    await reopened.close();
  }
});

for (const code of ["rate_limited", "invalid_input"] as const) {
  test(`entry 11 words survive an embedding error of ${code}`, async (t) => {
    const { index, model } = await folder(t);
    model.answer = async () => {
      throw new GroveIndexError(code, "refused", { details: { retryAfterMs: 60000 } });
    };
    const docs = documents.slice(0, code === "rate_limited" ? 2 : 1);
    const { job } = await index.submit({ documents: docs });
    if (code === "rate_limited") {
      await until(async () => (await index.job(job)).blocked?.code === code);
      await wordsOnly(index, job, docs.length);
    } else {
      const done = await waitForJob(index, job);
      assert.equal(done.outcome, "failed");
      assert.equal(done.errors[0]?.id, docs[0]!.id);
      assert.equal(done.errors[0]?.error.code, code);
    }
    for (const { id, markdown: words } of docs)
      assert.equal((await index.find({ words, mode: "keyword" })).hits[0]?.id, id);
  });
}

for (const outcome of ["failed", "cancelled"] as const) {
  test(`a resend finishes vectors after a ${outcome} words-only save`, async (t) => {
    const { index, model, release, rows, vector } = await folder(t);
    if (outcome === "failed")
      model.answer = async () => {
        throw new GroveIndexError("invalid_input", "refused");
      };
    const request = { documents: documents[0]! };
    const { job } = await index.submit(request);
    if (outcome === "cancelled") {
      await wordsOnly(index, job);
      await index.controlJob(job, "cancel");
      release();
    }
    assert.equal((await waitForJob(index, job)).outcome, outcome);
    assert.equal((await rows())[0]![vector], null);
    model.answer = async () => {};
    const retry = await index.submit(request);
    assert.equal((await waitForJob(index, retry.job)).outcome, "committed");
    assert.ok((await rows())[0]![vector]);
  });
}

for (const delayed of [false, true]) {
  test(`submitted audio keeps timed job vectors with delayed answer ${delayed}`, async (t) => {
    const hold = Promise.withResolvers<void>();
    const audio = Object.assign(new ScriptedAudioEmbedder(2), {
      jobs: {
        inputs: ["audio"] as const,
        pollIntervalMs: 0,
        timeoutMs: 30000,
        submit: async () => "clip",
        poll: async () => {
          if (delayed) await hold.promise;
          return {
            status: "ready" as const,
            segments: [
              { startS: 0, endS: 1, vector: new Float32Array([1, 0]) },
              { startS: 1, endS: 2, vector: new Float32Array([0, 1]) },
            ],
          };
        },
      },
    });
    const { index, release, rows } = await folder(t, {
      spaces: [audio],
      fields: { tags: "strings" },
    });
    release();
    try {
      const bytes = Buffer.from(spokenWav("crimson orchard")).toString("base64");
      const { job } = await index.submit({
        documents: { id: "clip", bytes, mediaType: "audio/wav", fields: { tags: ["a", "b"] } },
      });
      if (delayed) await wordsOnly(index, job);
      hold.resolve();
      assert.equal((await waitForJob(index, job)).outcome, "committed");
      const views = (await rows())
        .filter((r) => /#s\d+\.\d+$/.test(r.key))
        .sort((a, b) => a.key.localeCompare(b.key));
      for (const view of views) assert.deepEqual(Array.from(view.tags), ["a", "b"]);
      assert.deepEqual(
        views.map((r) => [JSON.parse(r.viewAnchor), Array.from(r[vectorColumn(audio.id)])]),
        [
          [{ startS: 0, endS: 1 }, [1, 0]],
          [{ startS: 1, endS: 2 }, [0, 1]],
        ],
      );
    } finally {
      hold.resolve();
    }
  });
}

test("entry 12 transcript passages are searchable while sound waits", async (t) => {
  const audio = new ScriptedAudioEmbedder();
  const hold = Promise.withResolvers<void>();
  const embed = audio.embedAudio.bind(audio);
  const calls = t.mock.method(audio, "embedAudio", async (clips: Uint8Array[]) => {
    await hold.promise;
    return embed(clips);
  });
  const { index, release } = await folder(t, {
    spaces: [audio],
    transcriber: new ScriptedTranscriber(),
  });
  release();
  try {
    const bytes = Buffer.from(spokenWav("crimson orchard\npearly moon")).toString("base64");
    const { job } = await index.submit({
      documents: { id: "recording", bytes, mediaType: "audio/wav" },
    });
    await wordsOnly(index, job);
    await until(async () => calls.mock.callCount() > 0);
    for (const words of ["orchard", "pearly"])
      assert.equal((await index.find({ words, mode: "keyword" })).hits[0]?.id, "recording");
    hold.resolve();
    assert.equal((await waitForJob(index, job)).outcome, "committed");
  } finally {
    hold.resolve();
  }
});

test("entry 13 a PNG is found by name before embedding and by example after", async (t) => {
  const { index, model, release } = await folder(t);
  const embed = model.embedImages.bind(model);
  const images = t.mock.method(model, "embedImages", async (input: Uint8Array[]) => {
    await model.answer([]);
    return embed(input);
  });
  const bytes = Buffer.from(PNG).toString("base64");
  await index.submit({ documents: note("hold", "holding") });
  await until(async () => model.calls.length === 1);
  const id = "magnolia.png";
  const { job } = await index.submit({ documents: { id, bytes, mediaType: "image/png" } });
  await wordsOnly(index, job);
  assert.equal((await index.find({ words: "magnolia", mode: "keyword" })).hits[0]?.id, id);
  release();
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  assert.ok(images.mock.callCount() > 0);
  assert.equal((await index.find({ like: { image: bytes } })).hits[0]?.id, id);
});
