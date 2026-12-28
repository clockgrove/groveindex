import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { sha256Hex, type Source } from "../src/source.ts";
import { pendingSource, syncSource } from "../src/sync-source.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spokenWav } from "./helpers/wav.ts";

const ids = ["note", "talk"];
const audio = spokenWav("a walk by the harbour");
const source: Source = {
  async list() {
    return ids.map((id) => ({ id, path: id, uri: `doc://${id}`, version: "1", text: id }));
  },
  async load(doc) {
    return {
      bytes: audio,
      views:
        doc.id === "note"
          ? []
          : [{ view: "clip", kind: "audio", sha256: sha256Hex(audio), read: async () => audio }],
    };
  },
};

async function open(t: TestContext) {
  const dir = await tempDir("unanchored");
  const model = new ScriptedTranscriber();
  const transcribe = t.mock.fn(model.transcribe.bind(model));
  const local = await LocalIndex.open({
    dir,
    fields: {},
    embedder: new ScriptedEmbedder(768),
    transcriber: { ...model, paid: true, transcribe },
  });
  t.after(async () => {
    await local.close();
    await cleanup(dir);
  });
  return { local, transcribe, transcriber: model.id };
}

test("a refused rebuild keeps every document when audio has no anchor", async (t) => {
  const { local, transcribe, transcriber } = await open(t);
  await syncSource(local, source, { transcriber });
  const before = await local.heldDocuments({ ids });
  assert.deepEqual(before.ids, ids);
  await assert.rejects(syncSource(local, source, { rebuild: true }), {
    details: { reason: "transcriber_not_named", transcriber, paid: true, leavesMachine: false },
  });
  assert.deepEqual(await local.heldDocuments({ ids }), before);
  assert.equal(transcribe.mock.callCount(), 1);
});

test("pending predicts a named transcription over HTTP even with unknown seconds", async (t) => {
  const { local, transcribe, transcriber } = await open(t);
  const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
  try {
    const remote = new GroveIndexClient({ url: server.url, key: bearer });
    const work = await pendingSource(remote, source, { rebuild: true });
    assert.equal(work.transcribeS, 0);
    assert.equal(transcribe.mock.callCount(), 0);
    await syncSource(remote, source, { rebuild: true, transcriber });
    assert.equal(transcribe.mock.callCount(), 1);
    assert.equal(work.needsTranscriber, true);
    assert.equal((await pendingSource(remote, source)).needsTranscriber, false);
  } finally {
    await server.close();
  }
});

test("a missing transcription decision cannot authorize a rebuild", async (t) => {
  const { local, transcriber } = await open(t);
  await syncSource(local, source, { transcriber });
  const pending = local.pending.bind(local);
  t.mock.method(local, "pending", async (...args: Parameters<typeof pending>) => {
    const work = await pending(...args);
    Reflect.deleteProperty(work, "needsTranscriber");
    return work;
  });
  await assert.rejects(syncSource(local, source, { rebuild: true }), {
    details: { reason: "transcriber_not_named", transcriber, paid: true, leavesMachine: false },
  });
  assert.deepEqual((await local.heldDocuments({ ids })).ids, ids);
});
