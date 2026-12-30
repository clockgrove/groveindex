import assert from "node:assert/strict";
import { once } from "node:events";
import { openIndex } from "../src/open-index.ts";
import type { SharedOptions } from "../src/shared.ts";

const options: SharedOptions = JSON.parse(process.argv[2]!);
const reader = await openIndex({ ...options, fields: { at: "number", topic: "string" } });
const pid = (await reader.status()).shared!.pid;
try {
  const query = { words: "lantern" };
  const filtered = await reader.find({
    ...query,
    filter: [{ field: "topic", op: "=", value: "red" }],
  });
  assert.deepEqual(filtered.hits.map((h) => h.id).sort(), ["a", "b"]);
  const grouped = await reader.find({ ...query, perValue: { field: "topic", limit: 1 } });
  assert.deepEqual(grouped.hits.map((h) => h.fields.topic).sort(), ["blue", "red"]);
  const listed = await reader.list({ filter: [{ field: "at", op: ">", value: 2 }] });
  assert.deepEqual(
    listed.documents.map((d) => d.id),
    ["c"],
  );
  await assert.rejects(openIndex({ ...options, fields: { topic: "number", at: "number" } }), {
    code: "invalid_input",
    message: /Field "topic"/,
  });
  await assert.rejects(openIndex({ ...options, fields: { topic: "string" } }), {
    code: "invalid_input",
    message: /Field "at"/,
  });
} finally {
  await reader.close();
}
const other = await openIndex({ ...options, collection: "other", fields: { weight: "number" } });
try {
  assert.equal((await other.describe()).fields.topic, undefined);
  await other.put({ id: "d", markdown: "lantern", fields: { weight: 4 } });
  const closed = once(process, "message");
  assert.equal((await other.status()).shared!.pid, pid);
  process.send!(pid);
  await closed;
  assert.equal((await other.status()).shared!.pid, pid);
  const found = await other.find({ words: "lantern" });
  assert.deepEqual(
    found.hits.map((h) => h.id),
    ["d"],
  );
  assert.equal(found.hits[0]!.fields.weight, 4);
} finally {
  await other.close();
  process.disconnect!();
}
