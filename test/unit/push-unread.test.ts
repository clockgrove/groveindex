import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { main } from "../../src/cli.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import type { AudioInput } from "../../src/transcriber.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function open(transcriber?: ScriptedTranscriber, memory = true) {
  const dir = await tempDir("push-unread");
  dirs.push(dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    ...(transcriber && { transcriber }),
    ...(memory && !transcriber && { store: new MemoryStore() }),
  });
  locals.push(index);
  return index;
}

const email = [
  "From: a@example.com",
  "Subject: Parts order",
  "MIME-Version: 1.0",
  'Content-Type: multipart/mixed; boundary="b"',
  "",
  "--b",
  "Content-Type: text/plain",
  "",
  "Please confirm the order.",
  "--b",
  'Content-Type: application/x-unknown-thing; name="blob.bin"',
  'Content-Disposition: attachment; filename="blob.bin"',
  "Content-Transfer-Encoding: base64",
  "",
  Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37) % 256)).toString("base64"),
  "--b--",
  "",
].join("\r\n");
const pushed = {
  id: "order",
  bytes: Buffer.from(email).toString("base64"),
  mediaType: "message/rfc822",
};

it("a put answers the attachments it could not read", async () => {
  const index = await open();
  const written = await index.put(pushed);
  assert.deepEqual(written.writtenIds, ["order"]);
  assert.equal(written.unread?.length, 1);
  assert.equal(written.unread?.[0]?.id, "order");
  assert.equal(written.unread?.[0]?.code, "attachment_not_converted");
  assert.match(written.unread?.[0]?.message ?? "", /blob\.bin/);
  const again = await index.put(pushed);
  assert.deepEqual(again.unchangedIds, ["order"]);
  assert.deepEqual(again.unread, written.unread);
});

it("an index in a folder answers an unchanged document with warnings as unchanged", async () => {
  const index = await open(undefined, false);
  const written = await index.put(pushed);
  assert.deepEqual(written.writtenIds, ["order"]);
  const again = await index.put(pushed);
  assert.deepEqual([again.writtenIds, again.unchangedIds], [[], ["order"]]);
  assert.deepEqual(again.unread, written.unread);
});

it("a put with nothing unread has no unread key", async () => {
  const index = await open();
  const r = await index.put({ id: "plain", markdown: "Just words." });
  assert.equal("unread" in r, false);
});

class Lossy extends ScriptedTranscriber {
  override async transcribe(audio: AudioInput) {
    const heard = await super.transcribe(audio);
    return {
      ...heard,
      warnings: [{ code: "speech_may_be_missing" as const, message: "Some may be missing" }],
    };
  }
}

it("a put whose speech may be missing some words is indexed and reported", async () => {
  const index = await open(new Lossy());
  const bytes = Buffer.from(spokenWav("copper lantern")).toString("base64");
  const r = await index.put({ id: "talk", bytes, mediaType: "audio/wav" });
  assert.deepEqual(r.unread, [
    { id: "talk", code: "decode_failed", message: "Some may be missing." },
  ]);
  assert.equal((await index.find({ words: "copper lantern", limit: 1 })).hits[0]?.id, "talk");
});

it("a put queued as a job reports what was not fully read in the job's status", async () => {
  const index = await open(undefined, false);
  const jobs = await index.jobs();
  const { job } = await jobs.submit({ documents: pushed });
  const done = await jobs.wait(job);
  assert.equal(done.outcome, "committed");
  assert.equal(done.unread?.length, 1);
  assert.equal(done.unread?.[0]?.id, "order");
  assert.equal(done.unread?.[0]?.code, "attachment_not_converted");
  const plain = await jobs.wait(
    (await jobs.submit({ documents: { id: "p", markdown: "words" } })).job,
  );
  assert.equal("unread" in plain, false);
});

it("gidx put prints the documents it could not fully read", async () => {
  const dir = await tempDir("push-unread-cli");
  dirs.push(dir);
  await writeFile(join(dir, "order.json"), JSON.stringify(pushed));
  let out = "";
  const io = { stdout: (s: string) => (out += s), stderr: (s: string) => (out += s) };
  const code = await main(
    ["--folder", join(dir, "index"), "--embedder", "scripted", "put", join(dir, "order.json")],
    io,
  );
  assert.equal(code, 0, out);
  assert.match(out, /put: 1 written, 0 unchanged\n1 not fully read:\nnot fully read: order \(/);
});
