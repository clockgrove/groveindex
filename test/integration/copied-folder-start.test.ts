import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FOLLOWING } from "../../src/index-format.ts";
import { noBucket } from "../helpers/bucket.ts";
import { ids, note, place } from "../helpers/saved-in-copy.ts";

test("a saved-in-copy writer starts on a folder made by following the copy", {
  skip: noBucket,
  timeout: 600_000,
}, async (t) => {
  const { serve } = await place(t);
  const writer = await serve();
  await writer.client.put(note("copied"));
  await writer.stop();
  const follower = await serve(["--follow"]);
  assert.deepEqual(await ids(follower.client), ["copied"]);
  await follower.stop();
  assert.ok(existsSync(join(follower.dir, FOLLOWING)));
  assert.equal(existsSync(join(follower.dir, "ledger.db")), false);
  const again = await serve([], follower.dir);
  assert.deepEqual(await ids(again.client), ["copied"]);
  await again.stop();
});
