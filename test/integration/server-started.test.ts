import assert from "node:assert/strict";
import os from "node:os";
import { test } from "node:test";
import { startServer } from "../../src/server.ts";
import { packageVersion } from "../../src/version.ts";
import { keys } from "../helpers/access.ts";

test("logs the machine once when the server starts", async (t) => {
  t.mock.method(os, "cpus", () => [{ model: "Test CPU" }, { model: "Test CPU" }]);
  t.mock.method(os, "availableParallelism", () => 1);
  t.mock.method(os, "totalmem", () => 8 * 2 ** 30);
  t.mock.method(process, "constrainedMemory", () => 2 ** 30);
  const lines: string[] = [];
  const server = await startServer({ indexes: [], keys, log: (line) => lines.push(line) });
  t.after(() => server.close());
  assert.equal((await fetch(server.url + "/healthz")).status, 200);
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]!);
  assert.deepEqual(entry, {
    time: new Date(entry.time).toISOString(),
    event: "started",
    version: packageVersion,
    cpuModel: "Test CPU",
    availableParallelism: 1,
    memoryBytes: 2 ** 30,
  });
});

for (const cpus of [[], [{ model: "unknown" }]]) {
  const scenario = cpus.length ? "unknown CPU model" : "empty CPU list";
  test(`missing machine details are omitted and the server still answers (${scenario})`, async (t) => {
    t.mock.method(os, "cpus", () => cpus);
    const unavailable = () => {
      throw new Error("unavailable");
    };
    t.mock.method(os, "availableParallelism", unavailable);
    t.mock.method(process, "constrainedMemory", unavailable);
    const lines: string[] = [];
    const server = await startServer({ indexes: [], keys, log: (line) => lines.push(line) });
    t.after(() => server.close());
    assert.equal((await fetch(server.url + "/healthz")).status, 200);
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]!);
    assert.deepEqual(entry, {
      time: new Date(entry.time).toISOString(),
      event: "started",
      version: packageVersion,
    });
  });
}
