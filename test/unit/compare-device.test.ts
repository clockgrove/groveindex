import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { compare } from "../../scripts/compare-device.ts";

test("device comparison runs the media and document fixtures on CPU twice", async () => {
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    "scripts/compare-device.ts",
    "--scripted",
  ]);
  const [cpu, candidate, result] = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.doesNotMatch(stderr, /falling back to CPU/);
  assert.deepEqual(cpu, {
    device: "cpu",
    providers: {
      siglip2: "cpu",
      clap: "cpu",
      text: "cpu",
      reranker: "cpu",
      cohere: null,
      whisper: "cpu",
      parakeet: null,
      silero: null,
    },
  });
  assert.deepEqual(candidate, cpu);
  assert.equal(result.maxDelta, 0);
  assert.equal(result.tolerance, 1e-4);
  assert(result.vectors > 0);
  assert.equal(result.rankings, 18);
});

test("device comparison rejects reordered hits, drift and non-finite values", () => {
  const sample = (value: number) => ({
    rankings: [[{ id: "a" }, { id: "b" }]],
    vectors: new Map([["input", [Float32Array.of(value)]]]),
  });
  const cpu = sample(0);
  assert.doesNotThrow(() => compare(cpu, sample(0.00009)));
  assert.throws(() => compare(cpu, sample(0.00011)), /differs by/);
  assert.throws(() => compare(cpu, sample(Number.NaN)), /differs by/);
  const reversed = sample(0);
  reversed.rankings[0]?.reverse();
  assert.throws(() => compare(cpu, reversed), /rankings differ/);
});
