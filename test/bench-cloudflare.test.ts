import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { promisify } from "node:util";
import { cloudflareRow } from "../bench/cloudflare.ts";

const run = promisify(execFile);
const replay = ["--fixture", "--cloudflare", "replay"];

it("adds the Cloudflare card-text row and embeds every retained query", async () => {
  const { stdout } = await run(process.execPath, ["bench/run.ts", ...replay, "--pad", "100"]);
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const scored = rows.filter((r) => r.bar === "words-shipped-p5");
  assert.equal(scored.length, 2);
  const row = scored[1];
  assert.match(row.embedder, /qwen3-embedding-0.6b synthetic fixture replay/);
  assert.equal(row.queryRequests, 6);
  assert.equal(row.n, 6);
  assert.equal(row.pass, row.measured >= 0.65);
});

it("adds a single Gemma space for media inputs and all ten queries", async () => {
  const result = await run(process.execPath, ["bench/media/run.ts", ...replay]).catch(
    (error: { code: number; stdout: string }) => error,
  );
  assert.equal(result.stdout.match(/synced 9 written/g)?.length, 2);
  const hosted = result.stdout.split("cloudflare/embeddinggemma-2 synthetic fixture replay")[1];
  assert.ok(hosted);
  assert.match(hosted, /42 requests/);
  assert.match(hosted, /embedded 6 images, 7 audio, 0 video, 19 texts/);
  assert.equal(hosted.match(/media-.*bar >=/g)?.length, 9);
  assert.match(hosted, /media-sound-moment .*miss/);
  assert.ok("code" in result && result.code === 1);
});

it("records vectors by input and never falls back to live requests on replay", async (t) => {
  assert.equal(await cloudflareRow("search", {}), undefined);
  await assert.rejects(cloudflareRow("search", { cloudflare: "replay" }), /requires/);
  const dir = await mkdtemp(join(tmpdir(), "cloudflare-recording-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "vectors.json");
  const options = { "cloudflare-recording": path };
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, result: { data: [[1, ...Array(1023).fill(0)]] } }),
  );
  const original = process.env;
  t.after(() => {
    process.env = original;
  });
  process.env = {
    CLOUDFLARE_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
    CLOUDFLARE_GATEWAY_ID: "fixture",
    CLOUDFLARE_API_TOKEN: "test-token",
  };
  const live = await cloudflareRow("search", { ...options, cloudflare: "live" });
  assert.ok(live);
  const expected = await live.embedder.embedTexts(["private input"]);
  await live.save();
  await assert.rejects(
    cloudflareRow("search", { ...options, cloudflare: "live" }),
    /already exists/,
  );
  assert.doesNotMatch(await readFile(path, "utf8"), /private input|test-token/);
  const recorded = await cloudflareRow("search", { ...options, cloudflare: "replay" });
  assert.ok(recorded);
  assert.deepEqual(await recorded.embedder.embedTexts(["private input"]), expected);
  await assert.rejects(recorded.embedder.embedTexts(["missing"]));
  assert.equal(request.mock.callCount(), 1);
});
