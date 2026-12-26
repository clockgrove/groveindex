import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openIndex, ScriptedEmbedder } from "../src/index.ts";
import { readForServer } from "../src/push.ts";
import { pdf } from "./helpers/documents.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

async function open(t: TestContext) {
  const dir = await tempDir("put-text");
  const index = await openIndex({
    backend: "local",
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return index;
}

for (const mediaType of ["text/plain", "text/markdown"]) {
  test(`put writes both ${mediaType} documents when one starts with a PDF prefix`, async (t) => {
    const index = await open(t);
    const text = "%PDF-1.7 is on the hinges";
    const result = await index.put([
      { id: "a", mediaType, bytes: Buffer.from("wooden door").toString("base64") },
      { id: "b", mediaType, bytes: Buffer.from(text).toString("base64") },
    ]);
    assert.ok("writtenIds" in result);
    assert.deepEqual(result.writtenIds, ["a", "b"]);
    const { hits } = await index.find({ words: "hinges" });
    assert.equal(hits[0]?.id, "b");
    assert.equal(hits[0].text, text);
  });
}

test("put preserves an RTF prefix in plain text", async (t) => {
  const index = await open(t);
  const text = String.raw`{\rtf1 is on the hinges`;
  await index.put({
    id: "a",
    mediaType: "text/plain",
    bytes: Buffer.from(text).toString("base64"),
  });
  const { hits } = await index.find({ words: "hinges" });
  assert.equal(hits[0]?.text, text);
});

test("put extracts text and a page anchor from a real PDF", async (t) => {
  const index = await open(t);
  const bytes = Buffer.from(pdf(["Brass hinges"])).toString("base64");
  await index.put({ id: "a", mediaType: "application/pdf", bytes });
  const { hits } = await index.find({ words: "hinges" });
  assert.equal(hits[0]?.text, "Brass hinges");
  assert.partialDeepStrictEqual(hits[0].anchor, { page: 1 });
});

for (const type of ["text/plain", "text/markdown", "markdown"]) {
  test(`put preserves a complete RTF prefix in ${type}`, async (t) => {
    const index = await open(t);
    const texts = [String.raw`{\rtf1 is on the hinges}`, String.raw`{\rtf1\ansi is on the hinges}`];
    await index.put(
      texts.map((text, i) => ({
        id: String(i),
        ...(type === "markdown"
          ? { markdown: text }
          : { mediaType: type, bytes: Buffer.from(text).toString("base64") }),
      })),
    );
    const { hits } = await index.find({ words: "hinges" });
    assert.deepEqual(hits.map((h) => h.text).sort(), texts.sort());
  });
}

test("put rejects a binary PDF as text and indexes the same bytes as PDF", async (t) => {
  const index = await open(t);
  const bytes = Buffer.from(pdf(["Brass hinges"], true)).toString("base64");
  for (const mediaType of ["text/plain", "text/markdown"]) {
    await assert.rejects(index.put({ id: "a", mediaType, bytes }), { name: "GroveIndexError" });
  }
  await index.put({ id: "a", mediaType: "application/pdf", bytes });
  const { hits } = await index.find({ words: "hinges" });
  assert.equal(hits[0]?.text, "Brass hinges");
  assert.partialDeepStrictEqual(hits[0].anchor, { page: 1 });
});

test("local and client-side files labelled as text still undergo content detection", async (t) => {
  const index = await open(t);
  const dir = await tempDir("put-rtf");
  t.after(() => cleanup(dir));
  const file = join(dir, "note.txt");
  await writeFile(file, String.raw`{\rtf1\ansi is on the hinges}`);
  const doc = { id: "local", file, mediaType: "text/plain" };
  await index.put([doc, await readForServer({ ...doc, id: "remote" })]);
  const { hits } = await index.find({ words: "hinges" });
  assert.deepEqual(
    hits.map((h) => h.text),
    ["is on the hinges", "is on the hinges"],
  );
});
