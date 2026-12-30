import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zipSync } from "fflate";
import {
  BASELINE_PINS,
  baselineReadiness,
  setupBaseline,
  setupFfmpeg,
} from "../../src/baseline.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { pinnedDownload } from "../../src/download.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const binary = Buffer.from("second build");
const archive = zipSync({ "bin/ffmpeg": binary });

async function fixture(t: TestContext, key: string) {
  const modelsDir = await mkdtemp(join(tmpdir(), "ffmpeg-fallback-"));
  const hits: string[] = [];
  const files = new Map<string, Uint8Array>([["/second.zip", archive]]);
  const server = createServer((req, res) => {
    const path = req.url ?? "";
    hits.push(path);
    const file = files.get(path);
    res.writeHead(file ? 200 : 404).end(file);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(modelsDir, { recursive: true, force: true });
  });
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const pins = structuredClone(BASELINE_PINS);
  const primary = pins.ffmpeg.builds[key]!;
  primary.url = base + "/first.zip";
  if (primary.fallback)
    Object.assign(primary.fallback, {
      url: base + "/second.zip",
      entry: "bin/ffmpeg",
      bytes: binary.length,
      sha256: sha(binary),
      archiveSha256: sha(archive),
    });
  const [platform, arch] = key.split("-") as [string, string];
  return {
    options: { modelsDir, pins, platform: { platform, arch }, ffmpeg: "" },
    hits,
    files,
    primary,
  };
}

for (const key of ["linux-x64", "linux-arm64", "win32-x64"]) {
  test(key + " setup and status recognize the second build without another download", async (t) => {
    const { options, hits } = await fixture(t, key);
    const { pins, modelsDir } = options;
    const model = { ...pins.models.text, files: [] };
    pins.models = { text: model, siglip2: model, reranker: model, clap: model, speech: [model] };
    pins.browser.builds[key] = { executable: "shell", sha256: sha(binary), bytes: binary.length };
    await mkdir(join(modelsDir, "browsers"));
    await writeFile(join(modelsDir, "browsers", "shell"), binary);
    const run = () => setupBaseline({ ...options, localModels: false });
    const first = await run();
    assert.equal(first.ready, true);
    assert.deepEqual(await readFile(first.pieces.ffmpeg.path), binary);
    assert.equal(first.pieces.ffmpeg.bytes, binary.length);
    assert.deepEqual(await baselineReadiness(modelsDir, options), first);
    assert.deepEqual(await run(), first);
    assert.deepEqual(hits, ["/first.zip", "/second.zip"]);
  });
}

for (const mismatch of ["primary", "archive", "executable"]) {
  test("setup refuses a checksum mismatch in the " + mismatch, async (t) => {
    const {
      options: { modelsDir, pins, platform },
      files,
      hits,
      primary,
    } = await fixture(t, "linux-x64");
    if (mismatch === "primary") files.set("/first.zip", archive);
    else if (mismatch === "archive") files.set("/second.zip", Buffer.from("bad archive"));
    else primary.fallback!.sha256 = primary.sha256;
    await assert.rejects(
      setupFfmpeg(modelsDir, pins, pinnedDownload(modelsDir), platform),
      (error: unknown) => {
        assert.ok(error instanceof GroveIndexError);
        assert.equal(error.code, "hash_mismatch");
        assert.equal(
          error.details.expected,
          mismatch === "primary"
            ? primary.archiveSha256
            : mismatch === "archive"
              ? sha(archive)
              : primary.sha256,
        );
        return true;
      },
    );
    assert.deepEqual(hits, mismatch === "primary" ? ["/first.zip"] : ["/first.zip", "/second.zip"]);
  });
}

test("macOS arm64 download failure explains how to supply FFmpeg", async (t) => {
  const {
    options: { modelsDir, pins, platform },
    hits,
  } = await fixture(t, "darwin-arm64");
  await assert.rejects(setupFfmpeg(modelsDir, pins, pinnedDownload(modelsDir), platform), {
    code: "download_failed",
    hint: /brew install ffmpeg.*gidx setup --ffmpeg/,
  });
  assert.deepEqual(hits, ["/first.zip"]);
});
