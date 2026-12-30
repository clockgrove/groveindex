import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { readBars } from "../../bench/bars.ts";
import { ScriptedVision, writeCardTexts } from "../../bench/card-text.ts";
import { cloudflareRanking, cloudflareRow, cloudflareSearch } from "../../bench/cloudflare.ts";
import { buildFixtureManifest, fixtureSource } from "../../bench/fixture.ts";
import { judgeRelevance, poolCandidates, ScriptedJudge } from "../../bench/relevance.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";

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

it("requires Qwen pool provenance and judgements for its actual top five", async () => {
  const manifest = buildFixtureManifest();
  const source = fixtureSource();
  const embedder = new ScriptedEmbedder();
  const bars = await readBars();
  const row = await cloudflareRow("search", { fixture: true, cloudflare: "replay" });
  assert.ok(row);
  await writeCardTexts({ manifest, source, provider: new ScriptedVision() });
  await poolCandidates({ manifest, source, embedder });
  await judgeRelevance({ manifest, source, judge: new ScriptedJudge() });
  await assert.rejects(cloudflareSearch(row, manifest, source, bars), /was not pooled with/);
  assert.equal(row.requests, 0);
  const extraRanking = await cloudflareRanking(row, manifest, source);
  const q = manifest.writtenQueries[0]!;
  const unique = manifest.images.find((i) => !q.candidates!.includes(i.id))!.id;
  extraRanking.results.get(q.id)!.unshift(unique);
  await poolCandidates({ manifest, source, embedder, extraRanking });
  assert.ok(q.candidates!.includes(unique));
  await assert.rejects(
    cloudflareSearch(row, manifest, source, bars, extraRanking),
    /unjudged Cloudflare result/,
  );
  await judgeRelevance({ manifest, source, judge: new ScriptedJudge() });
  const requests = row.requests;
  assert.equal((await cloudflareSearch(row, manifest, source, bars, extraRanking)).n, 6);
  assert.equal(row.requests, requests);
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

async function liveRecording(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "cloudflare-recording-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "vectors.json");
  const options = { "cloudflare-recording": path };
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
  return { live, path, options };
}

it("preserves Cloudflare error envelopes and records no rejected vectors", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: false, errors: [{ code: 5007 }] }),
  );
  const { live, path } = await liveRecording(t);
  await assert.rejects(live.embedder.embedTexts(["missing model"]), {
    code: "invalid_input",
    details: { status: 200, code: 5007 },
  });
  request.mock.mockImplementation(async () =>
    Response.json({ success: true, result: { data: [[1, 2]] } }),
  );
  await assert.rejects(live.embedder.embedTexts(["wrong size"]), { code: "embedder_changed" });
  await live.save();
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), {});
});

it("records vectors by input and never falls back to live requests on replay", async (t) => {
  assert.equal(await cloudflareRow("search", {}), undefined);
  await assert.rejects(cloudflareRow("search", { cloudflare: "replay" }), /requires/);
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ success: true, result: { data: [[1, ...Array(1023).fill(0)]] } }),
  );
  const { live, path, options } = await liveRecording(t);
  const expected = await live.embedder.embedTexts(["private input"]);
  await live.embedder.embedTexts(["private input"]);
  assert.equal(live.requests, 1);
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
