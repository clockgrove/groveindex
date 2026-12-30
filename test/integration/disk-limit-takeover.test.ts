import assert from "node:assert/strict";
import { test } from "node:test";
import { noBucket } from "../helpers/bucket.ts";
import { ids, note, place, refused } from "../helpers/saved-in-copy.ts";
import { until } from "../helpers/until.ts";

test("a server that takes the copy over keeps the disk limit it was started with", {
  timeout: 120_000,
  skip:
    (process.platform === "win32" && "Windows has no SIGUSR2 to tell a server with") || noBucket,
}, async (t) => {
  const { serve } = await place(t);
  const old = await serve();
  await old.client.put(note("a"));
  // Less than the folder takes: it downloads the index all the same, and answers searches.
  const next = await serve(["--follow", "--disk-limit", "1000"]);
  assert.deepEqual(await ids(next.client), ["a"]);
  next.child.kill("SIGUSR2");
  await until(async () => (await fetch(`${next.url}/writez`)).status === 200);
  const { code, details } = await refused(next.client.put(note("b")));
  assert.equal(code, "disk_full");
  assert.equal((details as { limitBytes: number }).limitBytes, 1000);
  assert.deepEqual(await ids(next.client), ["a"]);
  await next.stop();
  // So does a start that downloads it.
  const again = await serve(["--disk-limit", "1000"]);
  assert.deepEqual(await ids(again.client), ["a"]);
  assert.equal((await refused(again.client.put(note("b")))).code, "disk_full");
});
