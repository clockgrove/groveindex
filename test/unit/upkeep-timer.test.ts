import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { LanceStore } from "../../src/lance-store.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("a look that is due in 30 days does not come at once", async (t) => {
  const dir = await tempDir("upkeep-timer");
  cleanupLast(t, dir);
  const store = await LanceStore.open(dir, { embedders: [], fields: {} });
  t.after(() => store.close());
  let looks = 0;
  store.upkeepSoon = () => {
    looks++;
  };
  const at = Date.now() + 30 * 86_400_000;
  store.tendLater(at);
  store["lookLater"](at);
  await sleep(100);
  assert.equal(looks, 0);
});
