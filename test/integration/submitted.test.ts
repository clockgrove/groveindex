import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import type { LocalIndexOptions } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { waitForJob } from "../../src/portable.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { PNG } from "../helpers/hosted.ts";
import { until, within } from "../helpers/until.ts";
import { spokenWav } from "../helpers/wav.ts";
import { REFUSED, workersAi, workersAiEmbedder } from "../helpers/workers-ai.ts";

async function folder(t: TestContext, options: Partial<LocalIndexOptions>) {
  const dir = await tempDir("submitted");
  cleanupLast(t, dir);
  const index = await openIndex({
    backend: "local",
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(),
    ...options,
  });
  t.after(() => index.close());
  return index;
}

test("a picture submitted during a build is searchable after the switch", async (t) => {
  const next = Object.assign(new ScriptedEmbedder(), { id: "second" });
  const began = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const images = next.embedImages.bind(next);
  const seen: Uint8Array[] = [];
  next.embedImages = async (batch) => {
    seen.push(...batch);
    return images(batch);
  };
  const embed = next.embedTexts.bind(next);
  next.embedTexts = async (texts) => {
    if (texts.some((s) => s.includes("lantern"))) {
      began.resolve();
      await release.promise;
    }
    return embed(texts);
  };
  const index = await folder(t, { next: { embedder: next } });
  await index.put({ id: "note", markdown: "A lantern." });
  const bytes = Buffer.from(PNG).toString("base64");
  try {
    await index.controlReindex("start");
    await within(began.promise, "building the second table");
    const { job } = await index.submit({
      documents: { id: "pixel", bytes, mediaType: "image/png" },
    });
    assert.equal((await within(waitForJob(index, job), "picture job")).outcome, "committed");
    assert.ok(seen.some((image) => Buffer.from(image).equals(PNG)));
  } finally {
    release.resolve();
  }
  await until(async () => {
    const plan = await index.reindex();
    assert.equal(plan.missing, undefined);
    return plan.state === "switched";
  });
  assert.equal((await index.find({ like: { image: bytes } })).hits[0]?.id, "pixel");
});

for (const message of [
  "This processor lacks the VNNI instructions, without which Whisper can leave out speech, above all speech that repeats",
  "Some speech may be missing",
]) {
  test(`speech warning survives submission — ${message}`, async (t) => {
    const transcriber = new ScriptedTranscriber();
    const hear = transcriber.transcribe.bind(transcriber);
    transcriber.transcribe = async (audio) => ({
      ...(await hear(audio)),
      warnings: [{ code: "speech_may_be_missing", message }],
    });
    const index = await folder(t, { transcriber });
    const documents = {
      id: "talk",
      bytes: Buffer.from(spokenWav("copper lantern")).toString("base64"),
      mediaType: "audio/wav",
    };
    const direct = await index.put(documents);
    assert.ok("writtenIds" in direct);
    assert.deepEqual(direct.unread, [
      { id: "talk", code: "decode_failed", message: message + "." },
    ]);
    await index.remove(["talk"]);
    const { job } = await index.submit({ documents });
    const done = await waitForJob(index, job);
    assert.equal(done.outcome, "committed");
    assert.deepEqual(done.unread, direct.unread);
  });
}

test("a permanent refusal leaves another running job unblocked", async (t) => {
  const model = new ScriptedEmbedder();
  const embed = model.embedTexts.bind(model);
  const began = Promise.withResolvers<void>(),
    refuse = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  model.embedTexts = async (texts) => {
    if (texts.some((s) => s.includes("poison"))) {
      began.resolve();
      await refuse.promise;
      throw new GroveIndexError("model_missing", "Cannot embed this document.", {
        details: { reason: "text_image" },
      });
    }
    if (texts.some((s) => s.includes("lantern"))) await release.promise;
    return embed(texts);
  };
  const index = await folder(t, { embedder: model });
  const bad = await index.submit({ documents: { id: "bad", markdown: "A poison." } });
  try {
    await within(began.promise, "first model call");
    const other = await index.submit({ documents: { id: "other", markdown: "A lantern." } });
    await until(async () => (await index.job(other.job)).wordsOnly === 1);
    refuse.resolve();
    const failed = await within(waitForJob(index, bad.job), "refused job");
    assert.deepEqual(
      failed.errors.map((e) => [e.id, e.error.code]),
      [["bad", "model_missing"]],
    );
    const running = await index.job(other.job);
    assert.equal(running.outcome, "running");
    assert.equal(running.blocked, undefined);
    assert.deepEqual(running.errors, []);
  } finally {
    refuse.resolve();
    release.resolve();
  }
});

test("hosted text jobs retain all tries after their words are published", async (t) => {
  const model = await workersAi(t);
  const index = await folder(t, { embedder: workersAiEmbedder(model.url) });
  const release = Promise.withResolvers<void>();
  // Give the short text two real refusals. A try lost to a deleted file
  // would exhaust its three tries before the successful request.
  let attempts = 0;
  model.answer = async (texts) => {
    if (texts.some((s) => s.includes("harbour"))) await release.promise;
    if (texts.some((s) => s.includes("lantern")) && ++attempts <= 2) return REFUSED;
  };
  const markdown = Array.from(
    { length: 90 },
    (_, i) => `Part ${i}: ${"a quiet harbour ".repeat(50)}`,
  ).join("\n\n");
  // The newest job goes first. Its long text gets a request of its own.
  const jobs = [
    await index.submit({ documents: { id: "short", markdown: "A lantern." } }),
    await index.submit({ documents: { id: "long", markdown } }),
  ];
  try {
    await until(async () =>
      (await Promise.all(jobs.map((j) => index.job(j.job)))).every((j) => j.wordsOnly === 1),
    );
  } finally {
    release.resolve();
  }
  for (const { job } of jobs) {
    const done = await waitForJob(index, job);
    assert.deepEqual(done.errors, []);
    assert.equal(done.committed, 1);
  }
  assert.equal(attempts, 3);
});
