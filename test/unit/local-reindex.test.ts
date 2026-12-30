import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pausedJob } from "../helpers/jobs.ts";
import type { LocalIndex as Opened, LocalIndexOptions } from "../../src/local.ts";
import { openIndex } from "../../src/open-index.ts";
import { waitForJob } from "../../src/portable.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { sha256Hex } from "../../src/source.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const words = ["herons", "lanterns", "orchards", "rivers", "summits"];
const notes = words.map((id) => ({ id, markdown: `Many ${id} nearby` }));
const picture = {
  id: "pixel",
  mediaType: "image/png",
  bytes:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=",
};
const png = Buffer.from(picture.bytes, "base64");
const named = (id: string, textOnly = false) =>
  Object.assign(new ScriptedEmbedder(128, textOnly ? { inputs: ["text"] } : {}), {
    id,
  }) as ScriptedEmbedder;

async function folder(t: TestContext) {
  const dir = await tempDir("local-reindex");
  cleanupLast(t, dir);
  const first = new ScriptedEmbedder(128);
  const second = named("second");
  const next = { embedder: second };
  const open = async (options: Partial<LocalIndexOptions> = { next }) => {
    const index = await openIndex({
      backend: "local",
      dir,
      fields: {},
      embedder: first,
      ...options,
    });
    t.after(() => index.close());
    return index;
  };
  return { dir, first, second, next, open };
}

type Folder = Awaited<ReturnType<Awaited<ReturnType<typeof folder>>["open"]>>;

async function fill(index: Folder) {
  await index.put(notes.slice(0, 3));
  const job = await index.submit({ documents: notes[3]! });
  assert.equal((await waitForJob(index, job.job)).outcome, "committed");
  const { id, markdown: text } = notes[4]!;
  await index.sync({
    documents: [
      {
        id,
        uri: "doc://" + id,
        version: "1",
        text,
        content: { sha256: sha256Hex(text), views: [] },
      },
    ],
  });
}

async function reaches(
  index: Folder,
  state: "missing" | "switched",
  from: "missing" | "building" = "building",
) {
  for (let ms = 20; ; ms = Math.min(1000, ms * 2)) {
    const status = await index.reindex();
    assert.equal(status.blocked, undefined, JSON.stringify(status.blocked));
    if (status.state === state) return status;
    assert.equal(status.state, from, JSON.stringify(status));
    await sleep(ms);
  }
}

test("local reindex 1 requires next for both operations", async (t) => {
  const { open } = await folder(t);
  const index = await open({});
  const error = { code: "invalid_input", message: /next/ };
  await assert.rejects(index.reindex(), error);
  await assert.rejects(index.controlReindex("start"), error);
});

test("local reindex 2 keeps put, submit and sync searchable and embeds each text once", async (t) => {
  const { open, first, second } = await folder(t);
  const index = await open();
  await fill(index);
  const plan = await index.reindex();
  assert.equal(plan.state, "none");
  assert.equal(plan.documents, 5);
  assert.equal(plan.missing, undefined);
  assert.ok(plan.spaces.some((s) => s.space === second.id && s.texts > 0));
  const record = (space: ScriptedEmbedder) => {
    const calls: string[] = [];
    const embed = space.embedTexts.bind(space);
    space.embedTexts = async (texts) => {
      calls.push(...texts.filter((text) => text.includes("nearby")));
      return embed(texts);
    };
    return calls;
  };
  const before = record(first),
    after = record(second);
  const search = async () => {
    assert.equal((await index.find({ words: "herons", limit: 1 })).hits[0]?.id, "herons");
  };
  const driver = (index as Opened).lanceStore!.reindex!;
  const searches: Promise<void>[] = [];
  driver["o"].onStep = () => {
    const checked = search();
    checked.catch(() => {});
    searches.push(checked);
  };
  await index.controlReindex("start");
  await search();
  await reaches(index, "switched");
  assert.ok(searches.length > 0);
  await Promise.all(searches);
  assert.equal((await index.status()).reindex?.state, "switched");
  assert.deepEqual(before, []);
  assert.deepEqual(after.sort(), notes.map((n) => n.markdown).sort());
  await index.close();
  const reopened = await open({ embedder: second });
  for (const word of words) {
    const hit = (await reopened.find({ words: word, limit: 1 })).hits[0];
    assert.equal(hit?.id, word);
    assert.ok(
      hit?.signals.some(
        (s) => s.space === second.id && ["words-image", "words-text"].includes(s.signal),
      ),
    );
  }
});

test("local reindex 3 waits for missing media and accepts a fresh put after switch", async (t) => {
  const { open } = await folder(t);
  const index = await open();
  await fill(index);
  await index.put(picture);
  const missing = { documents: 1, ids: [picture.id] };
  assert.deepEqual((await index.reindex()).missing, missing);
  await index.controlReindex("start");
  assert.deepEqual((await reaches(index, "missing")).missing, missing);
  await index.controlReindex("switch");
  await reaches(index, "switched", "missing");
  await index.put(picture);
  assert.equal((await index.find({ like: { image: picture.bytes } })).hits[0]?.id, picture.id);
});

test("local reindex 4 reads a PNG from the blob source and switches automatically", async (t) => {
  const { dir, open, next } = await folder(t);
  const uri = join(dir, "blobs");
  await mkdir(join(uri, "sha256"), { recursive: true });
  const index = await open({ next, blobSource: { uri } });
  await fill(index);
  await index.put(picture);
  assert.deepEqual((await index.reindex()).missing, { documents: 1, ids: [picture.id] });
  await writeFile(join(uri, "sha256", sha256Hex(png)), png);
  assert.equal((await index.reindex()).missing, undefined);
  await index.controlReindex("start");
  assert.equal((await reaches(index, "switched")).missing, undefined);
  assert.equal((await index.find({ like: { image: picture.bytes } })).hits[0]?.id, picture.id);
});

test("local reindex 5 catches up the kept table on back and drops it on finish", async (t) => {
  const { open, first } = await folder(t);
  const index = await open();
  await index.put(notes[0]!);
  await index.controlReindex("start");
  await reaches(index, "switched");
  await index.put(notes[1]!);
  await index.controlReindex("back");
  await reaches(index, "switched");
  assert.equal((await index.status()).recordedEmbedder?.id, first.id);
  assert.equal((await index.find({ words: "lanterns" })).hits[0]?.id, "lanterns");
  assert.equal((await index.controlReindex("finish")).state, "none");
  await assert.rejects(index.controlReindex("back"), { code: "conflict" });
});

test("local reindex 5 keeps concurrent saves during back", async (t) => {
  const { open, first } = await folder(t);
  const index = await open();
  await index.put(notes[0]!);
  await index.controlReindex("start");
  await reaches(index, "switched");

  const ids = Array.from({ length: 60 }, (_, i) => `save-${i}`);
  await index.controlReindex("back");
  const saves = await Promise.allSettled(
    ids.map((id) => index.put({ id, markdown: `Lantern ${id}` })),
  );
  await reaches(index, "switched");
  assert.equal((await index.status()).recordedEmbedder?.id, first.id);
  for (const [i, save] of saves.entries()) {
    if (save.status === "rejected") throw save.reason;
    assert.ok("writtenIds" in save.value);
    assert.deepEqual(save.value.writtenIds, [ids[i]]);
  }
  assert.deepEqual((await index.heldDocuments({ ids })).ids.sort(), ids.sort());
});

test("local reindex 5 releases queued saves when a put outlasts the hold", async (t) => {
  const { open, first } = await folder(t);
  const index = await open();
  await index.put(notes[0]!);
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const embed = first.embedTexts.bind(first);
  first.embedTexts = async (texts) => {
    if (texts.some((text) => text.includes("lanterns"))) {
      started.resolve();
      await resume.promise;
    }
    return embed(texts);
  };
  const driver = (index as Opened).lanceStore!.reindex!;
  const held = Promise.withResolvers<void>();
  const calm = driver["o"].calm;
  driver["o"].calm = (...args) => {
    driver["o"].calm = calm;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    held.resolve();
    return calm(...args);
  };
  const slow = index.put(notes[1]!);
  let job: string;
  try {
    await started.promise;
    await index.controlReindex("start");
    await held.promise;
    const queued = index.submit({ documents: notes[2]! });
    t.mock.timers.tick(30_000);
    t.mock.timers.reset();
    const saved = await Promise.race([queued, sleep(5000, undefined, { ref: false })]);
    assert.ok(saved, "submit still waiting for the slow put");
    job = saved.job;
    assert.equal((await index.reindex()).state, "building");
  } finally {
    resume.resolve();
    await slow;
  }
  assert.equal((await waitForJob(index, job)).outcome, "committed");
  driver.drive();
  await reaches(index, "switched");
  const ids = words.slice(0, 3);
  assert.deepEqual((await index.heldDocuments({ ids })).ids.sort(), ids.sort());
});

test("local reindex 6 closes after one batch and resumes without repeating it", async (t) => {
  const { open, second } = await folder(t);
  const index = await open();
  const docs = Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    markdown: `Orchard number ${i}`,
  }));
  await index.put(docs);
  const embed = second.embedTexts.bind(second);
  const paid: string[] = [];
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  second.embedTexts = async (texts) => {
    paid.push(...texts.filter((text) => text.includes("Orchard")));
    if (paid.length) {
      started.resolve();
      await resume.promise;
    }
    return embed(texts);
  };
  await index.controlReindex("start");
  await started.promise;
  const closing = index.close();
  resume.resolve();
  await closing;
  assert.equal(paid.length, 32);
  const reopened = await open();
  await reopened.controlReindex("start");
  await reaches(reopened, "switched");
  assert.deepEqual(paid.sort(), docs.map((d) => d.markdown).sort());
});

test("local reindex 7 adds, replaces and removes a secondary text space", async (t) => {
  const { open, first } = await folder(t);
  let spaces: ScriptedEmbedder[] = [];
  for (const target of [[named("text-a", true)], [named("text-b", true)], []]) {
    const index = await open({ spaces, next: { embedder: first, spaces: target } });
    if (!spaces.length) await index.put(notes[0]!);
    await index.controlReindex("start");
    await reaches(index, "switched");
    assert.deepEqual(
      (await index.describe()).spaces.map((e) => e.id),
      [first, ...target].map((e) => e.id),
    );
    const hit = (await index.find({ words: "herons" })).hits[0];
    assert.equal(hit?.id, "herons");
    for (const space of target) assert.ok(hit?.signals.some((s) => s.space === space.id));
    await index.controlReindex("finish");
    await index.close();
    spaces = target;
  }
});

test("local reindex 8 opening the earlier table explains how to go back", async (t) => {
  const { open } = await folder(t);
  const index = await open();
  await index.put(notes[0]!);
  await index.controlReindex("start");
  await reaches(index, "switched");
  await index.close();
  await assert.rejects(open({}), {
    code: "embedder_changed",
    hint: /^(?!.*rebuild).*reindex.*back/i,
  });
  const both = await open();
  assert.equal((await both.status()).recordedEmbedder?.id, "second");
});

test("local reindex reads waiting files before the source and checks the source view hash", async (t) => {
  const { open, next } = await folder(t);
  const other = Buffer.from("another image");
  const loads: string[] = [];
  const index = await open({
    next,
    source: {
      list: async () =>
        [picture.id, "other"].map((id) => ({ id, path: id, uri: "doc://" + id, version: "1" })),
      load: async ({ id }) => {
        loads.push(id);
        return { bytes: other, views: [{ view: "original", image: other }] };
      },
    },
  });
  await index.put([picture, { ...picture, id: "other", bytes: other.toString("base64") }]);
  const jobs = await (index as Opened).queue();
  await pausedJob(jobs, { ...picture, id: "waiting" });
  assert.equal((await index.reindex()).missing, undefined);
  assert.deepEqual(loads, ["other"]);
  await index.controlReindex("start");
  await reaches(index, "switched");
  assert.deepEqual(loads, ["other", "other"]);
});
