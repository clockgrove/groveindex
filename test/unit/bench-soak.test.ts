import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { soak, verdict } from "../../bench/container/soak.ts";
import type { GroveIndexClient } from "../../src/client.ts";
import type { IndexStatus } from "../../src/contract/status.ts";
import { GroveIndexError } from "../../src/errors.ts";

/** A short run against a server whose status is `at(n)` when it is asked for the n-th time. */
async function ran(
  t: { after(f: () => void): void },
  at: (n: number) => Partial<IndexStatus>,
  remove = async () => {},
) {
  const { exitCode } = process;
  t.after(() => {
    process.exitCode = exitCode;
  });
  process.exitCode = undefined;
  let asked = 0;
  // Every note is there until it is removed.
  const removed = new Set<string>();
  const client = {
    find: async ({ words }: { words: string }) => ({
      hits: removed.has(words) ? [] : [{ id: "note" }],
    }),
    put: async () => {},
    remove: async ([id]: string[]) => {
      await remove();
      removed.add(id!.replace("soak-", "mark"));
    },
    status: async () => at(asked++),
  };
  const samples = await soak({
    client: client as unknown as GroveIndexClient,
    metrics: async () => "",
    stored: async () => ({ objects: 1, bytes: 1, tables: {} }),
    minutes: 0.005,
    documents: 0,
    every: 0.05,
    pause: 5,
    log: () => {},
  });
  assert.ok(samples.length >= 2);
  const errors = samples.reduce((sum, sample) => sum + sample.errors, 0);
  const lines = verdict(samples);
  return { failed: process.exitCode === 1, errors, lines };
}

test("a long run fails when the server was started again, also when no request failed", async (t) => {
  // One restart was before the work.
  const whole = await ran(t, () => ({ server: { restarts: 1 } }));
  assert.equal(whole.failed, false);
  assert.equal(whole.errors, 0);
  assert.ok(whole.lines.some((line) => line.endsWith("damaged index: 0.")));
  const again = await ran(t, (n) => ({ server: { restarts: n < 2 ? 1 : 2 } }));
  assert.equal(again.failed, true);
  assert.equal(again.errors, 0);
  assert.ok(again.lines.some((line) => line.endsWith("damaged index: 1.")));
});

test("a long run reports a repair that its last removal met after the time was over", async (t) => {
  const unavailable = new GroveIndexError("unavailable", "The server starts again.");
  let refused = 0;
  let repairs = false;
  const { failed, errors, lines } = await ran(
    t,
    () => {
      // The server does not answer at once: it starts again first.
      if (repairs && refused++ === 0) throw unavailable;
      return { server: { restarts: repairs ? 1 : 0 } };
    },
    async () => {
      await sleep(600);
      repairs = true;
      throw unavailable;
    },
  );
  assert.equal(failed, true);
  assert.equal(errors, 2, "the removal and the first question after it");
  assert.ok(lines.includes("Requests that failed: 2."));
  assert.ok(lines.some((line) => line.endsWith("damaged index: 1.")));
});

test("a long run fails when the server says that its index is damaged", async (t) => {
  const table = "documents_a";
  const { failed, errors, lines } = await ran(t, () => ({ damaged: { table, hint: "" } }));
  assert.equal(failed, true);
  assert.equal(errors, 0);
  assert.ok(lines.includes(`The server found its index damaged, in the table ${table}.`));
});
