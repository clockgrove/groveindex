import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { endSignal } from "../../src/deadline.ts";
import type { Embedder } from "../../src/embedder.ts";
import { embedExample, embedWords, sharingWords } from "../../src/query-words.ts";

const vector = [Float32Array.of(1, 0)];
const space = (embedTexts: Embedder["embedTexts"], paid: boolean): Embedder => ({
  id: "space",
  revision: "1",
  dimension: 2,
  paid,
  embedTexts,
});

test("a search stops waiting for a service that does not embed its words, and not for a local model", async () => {
  let signal: AbortSignal | undefined;
  const silent = space(() => {
    signal = endSignal();
    return new Promise(() => {});
  }, true);
  await assert.rejects(embedWords(silent, "lantern", 20), {
    code: "remote_failed",
    details: { space: "space", timeoutMs: 20 },
  });
  assert.equal(signal?.aborted, true);
  const loading = space(() => sleep(60, vector), false);
  assert.deepEqual(await embedWords(loading, "lantern", 20), vector);
});

test("a search stops waiting for a service that does not embed its example, and not for a local model", async () => {
  const bytes = Uint8Array.of(1);
  let signal: AbortSignal | undefined;
  const silent = () => {
    signal = endSignal();
    return new Promise<never>(() => {});
  };
  const paid = { ...space(silent, true), embedImages: silent, embedAudio: silent };
  for (const kind of ["image", "audio"] as const) {
    await assert.rejects(embedExample(paid, kind, bytes, 20), {
      code: "remote_failed",
      details: { space: "space", timeoutMs: 20 },
    });
    assert.equal(signal?.aborted, true);
  }
  const loading = { ...space(silent, false), embedImages: () => sleep(60, vector) };
  assert.deepEqual(await embedExample(loading, "image", bytes, 20), vector);
});

test("searches for the same words, run as one, embed them once", async () => {
  let calls = 0;
  const paid = space(async () => (calls++, vector), true);
  await sharingWords(() => Promise.all([embedWords(paid, "lantern"), embedWords(paid, "lantern")]));
  assert.equal(calls, 1);
});
