/**
 * Proves a running server answers: `node scripts/prove-server.ts <url> <key>`. It waits for
 * /readyz, runs a sync job to its end, parses a file in the sandbox and finds both documents.
 */
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { GroveIndexClient } from "../src/client.ts";
import { waitForJob } from "../src/portable.ts";
import { sha256Hex } from "../src/source.ts";

const [url, key] = process.argv.slice(2) as [string, string];
const started = performance.now();
const seconds = () => ((performance.now() - started) / 1000).toFixed(1);

for (;;) {
  const ready = await fetch(`${url}/readyz`).catch(() => undefined);
  if (ready?.status === 200) break;
  if (performance.now() - started > 300_000)
    throw new Error(`Not ready after ${seconds()} s: ${ready?.status ?? "no answer"}.`);
  await pause(250);
}
console.log(`ready after ${seconds()} s`);

const client = new GroveIndexClient({ url, key });
const text = "A red lantern on the porch.";
const sha256 = sha256Hex(text);
const views = [{ view: "text", kind: "text" as const, sha256, text }];
const lantern = { id: "lantern", uri: "doc:lantern", version: "1", text };
const queued = await client.sync({ documents: [{ ...lantern, content: { sha256, views } }] });
if ("job" in queued) assert.equal((await waitForJob(client, queued.job)).outcome, "committed");
console.log(`synced after ${seconds()} s`);

const bytes = Buffer.from("name,place\nwindmill,harbour\n").toString("base64");
await client.put({ id: "table", bytes, mediaType: "text/csv" });
await client.put({ id: "note", markdown: "# Harbour\n\nThe ferry leaves at dusk." });
for (const [words, id] of [
  ["red lantern", "lantern"],
  ["windmill harbour", "table"],
  ["ferry dusk", "note"],
]) {
  const { hits } = await client.find({ words, mode: "keyword" });
  assert.equal(hits[0]?.id, id);
}
console.log(`found after ${seconds()} s`);
