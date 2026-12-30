import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  BASELINE_PINS,
  baselineReadiness,
  installedFfmpegPath,
  setupBaseline,
} from "../../src/baseline.ts";
import { resolveFfmpeg } from "../../src/media.ts";

async function installedBaseline(t: TestContext) {
  const modelsDir = await mkdtemp(join(tmpdir(), "setup-ffmpeg-"));
  const previous = process.env.GROVEINDEX_FFMPEG;
  t.after(async () => {
    if (previous === undefined) delete process.env.GROVEINDEX_FFMPEG;
    else process.env.GROVEINDEX_FFMPEG = previous;
    await rm(modelsDir, { recursive: true, force: true });
  });
  const platform = { platform: "linux", arch: "x64" };
  const pins = structuredClone(BASELINE_PINS);
  const model = { ...pins.models.text, files: [] };
  pins.models = { text: model, siglip2: model, reranker: model, clap: model, speech: [model] };
  const binary = Buffer.from("installed");
  const file = { bytes: binary.length, sha256: createHash("sha256").update(binary).digest("hex") };
  Object.assign(pins.ffmpeg.builds["linux-x64"]!, file);
  pins.browser.builds["linux-x64"] = { executable: "shell", ...file };
  for (const path of [
    installedFfmpegPath(modelsDir, platform),
    join(modelsDir, "browsers", "shell"),
  ]) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, binary, { mode: 0o755 });
  }
  const missing = join(modelsDir, "gone");
  process.env.GROVEINDEX_FFMPEG = missing;
  return { missing, options: { modelsDir, platform, pins, localModels: false } };
}

test("setup identifies the missing GROVEINDEX_FFMPEG file despite an installed build", async (t) => {
  const { missing, options } = await installedBaseline(t);
  await assert.rejects(setupBaseline(options), {
    code: "invalid_input",
    message: `GROVEINDEX_FFMPEG names a missing or unusable FFmpeg executable: ${missing}`,
  });
});

test("readiness and reading agree on an unusable override and option precedence", async (t) => {
  const { options } = await installedBaseline(t);
  assert.equal(resolveFfmpeg(options), null);
  const status = await baselineReadiness(options.modelsDir, options);
  assert.equal(status.pieces.ffmpeg.installed, true);
  assert.equal(status.ready, false);
  const explicit = { ...options, ffmpeg: process.execPath };
  const setup = await setupBaseline(explicit);
  assert.equal(setup.ready, true);
  assert.equal(setup.pieces.ffmpeg.path, process.execPath);
  assert.equal(resolveFfmpeg(explicit), setup.pieces.ffmpeg.path);
});

test("setup and reading reject a non-executable installed FFmpeg without a PATH fallback", {
  skip: process.platform === "win32",
}, async (t) => {
  const { options } = await installedBaseline(t);
  delete process.env.GROVEINDEX_FFMPEG;
  const previous = process.env.PATH;
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  process.env.PATH = "";
  const path = installedFfmpegPath(options.modelsDir, options.platform);
  assert.equal(resolveFfmpeg(options), path);
  await chmod(path, 0o644);
  assert.equal(resolveFfmpeg(options), null);
  const status = await setupBaseline(options);
  assert.equal(status.pieces.ffmpeg.installed, true);
  assert.equal(status.ready, false);
});
