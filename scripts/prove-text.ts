/** Run in a network-isolated container. Only the installed package and loopback are available. */
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { setTimeout as pause } from "node:timers/promises";

const { GroveIndexClient } = (await import(
  "/opt/groveindex/node_modules/@clockgrove/groveindex/dist/" + "client.js"
)) as typeof import("../src/client.ts");
const url = "http://127.0.0.1:7700";
const until = Date.now() + 300_000;
while (!(await fetch(url + "/readyz").catch(() => undefined))?.ok) {
  assert.ok(Date.now() < until, "server did not become ready");
  await pause(250);
}
let timing = "";
const client = new GroveIndexClient({
  url,
  key: process.env.PROOF_KEY!,
  fetch: async (...args) => {
    const response = await fetch(...args);
    timing = response.headers.get("server-timing") ?? "";
    return response;
  },
});
const documents = [
  { id: "train", markdown: "The train leaves the station at noon." },
  { id: "fruit", markdown: "An apple grows in the orchard." },
  { id: "book", markdown: "The library lends books to readers." },
];
const before = await client.status();
assert.ok(before.server);
assert.equal(before.server.image, process.env.GROVEINDEX_VARIANT);
if (before.server.image === "text") {
  const models = ["bekko-embedding-v1-a25m", "ms-marco-MiniLM-L-6-v2"];
  assert.deepEqual(before.server.localModels, models);
  assert.deepEqual((await readdir("/models")).sort(), models);
  const refusal = {
    code: "model_missing",
    message: /full image ghcr\.io\/clockgrove\/groveindex:/,
  };
  const bytes = "YQ==";
  for (const mediaType of ["image/png", "audio/wav", "video/mp4"])
    await assert.rejects(client.put({ id: "unsupported", mediaType, bytes }), refusal);
  for (const like of [{ image: bytes }, { audio: bytes }])
    await assert.rejects(client.find({ like }), refusal);
}
const reopen = process.argv[2] === "reopen";
assert.equal(before.documents, reopen ? documents.length : 0);
async function searches() {
  const results = [];
  for (const [mode, words, id] of [
    ["keyword", "orchard", "fruit"],
    ["vector", "borrowing a novel", "book"],
    ["hybrid", "when does the train depart", "train"],
  ] as const) {
    const { hits } = await client.find({ mode, words });
    assert.equal(hits[0]?.id, id);
    assert.match(timing, /\brerank;dur=/);
    if (mode === "vector") assert.match(timing, /\bembed;dur=/);
    results.push(
      hits.map(({ id, score }) => {
        assert.ok(Number.isFinite(score));
        return { id, score };
      }),
    );
  }
  return results;
}
const previous = reopen ? await searches() : undefined;
const put = await client.put(documents);
assert.ok(!("job" in put));
if (reopen) {
  assert.equal(put.embeddedTexts, 0);
  assert.deepEqual(put.unchangedIds.sort(), documents.map((d) => d.id).sort());
  assert.deepEqual(put.writtenIds, []);
} else {
  assert.ok(put.embeddedTexts > 0);
  assert.equal(put.writtenIds.length, documents.length);
}
const answers = await searches();
if (previous) assert.deepEqual(answers, previous);
console.log(JSON.stringify(answers));
