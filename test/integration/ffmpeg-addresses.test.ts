import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { ffmpegProblems } from "../../scripts/mirror-models.ts";
import { BASELINE_PINS } from "../../src/baseline.ts";

test("Model mirror names each unavailable FFmpeg address even when the other works", async (t) => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.method + " " + req.url);
    if (req.url === "/linux-x64") return req.socket.destroy();
    res.writeHead(req.url === "/win32-x64/second" ? 404 : 200).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const pins = structuredClone(BASELINE_PINS);
  for (const [key, build] of Object.entries(pins.ffmpeg.builds)) {
    build.url = base + "/" + key;
    if (build.fallback) build.fallback.url = build.url + "/second";
  }
  const problems = await ffmpegProblems(pins);
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => p.includes(base + "/linux-x64:")));
  assert.ok(problems.includes("FFmpeg " + base + "/win32-x64/second: HTTP 404"));
  assert.deepEqual(hits.sort(), [
    "HEAD /darwin-arm64",
    "HEAD /linux-arm64",
    "HEAD /linux-arm64/second",
    "HEAD /linux-x64",
    "HEAD /linux-x64/second",
    "HEAD /win32-x64",
    "HEAD /win32-x64/second",
  ]);
});
