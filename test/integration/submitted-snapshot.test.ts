import assert from "node:assert/strict";
import { test } from "node:test";
import { settled } from "../../src/portable.ts";
import { noBucket } from "../helpers/bucket.ts";
import { ids, note, place } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

test("restoring a snapshot between removal and resubmission keeps the document out", {
  skip: noBucket,
}, async (t) => {
  const { s3, serve } = await place(t);
  const flags = ["--backup", `${s3.root}/backup`];
  const first = await serve(flags);
  const { client } = first;
  await client.put([note("kept"), note("again")]);
  await client.remove(["again"]);
  const id = await client.takeSnapshot();
  await until(async () => (await client.snapshots()).snapshots.some((s) => s.id === id));
  const { job } = await client.submit({ documents: note("again") });
  assert.equal((await settled(() => client.job(job))).committed, 1);
  assert.deepEqual(await ids(client), ["again", "kept"]);
  await client.restoreSnapshot(id);
  await first.closed;
  const second = await serve(flags);
  assert.deepEqual(await ids(second.client), ["kept"]);
});
