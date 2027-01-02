import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zipSync } from "fflate";
import { BASELINE_PINS, installedFfmpegPath, setupFfmpeg } from "../../src/baseline.ts";
import { cudaHost, installCuda } from "../../src/cuda.ts";
import { cudaPackages } from "../../src/cuda-files.ts";
import { pinnedDownload } from "../../src/download.ts";
import { setupModel } from "../../src/setup.ts";

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const binary = Buffer.alloc(32768, 17);
const cut = 8192;
const archive = Buffer.from(zipSync({ "bin/tool": binary }, { level: 0 }));

async function fixture(t: TestContext, piece: string, mode: string) {
  const root = await mkdtemp(join(tmpdir(), "setup-resume-"));
  const modelsDir = join(root, "models");
  const data = piece === "model" ? binary : archive;
  const requests: {
    range: string | undefined;
    validator: string | string[] | undefined;
    bytes: number;
  }[] = [];
  let stopped = false;
  const server = createServer((req, res) => {
    const range = req.headers.range;
    const [, a, b] = /^bytes=(\d+)-(\d*)$/.exec(range ?? "") ?? [];
    let start = Number(a ?? 0);
    let end = b ? Number(b) + 1 : data.length;
    const validator = req.headers["if-range"];
    if (stopped && range && mode === "rejected") {
      requests.push({ range, validator, bytes: 0 });
      res.writeHead(416).end();
      return;
    }
    const changed = stopped && mode === "changed";
    res.setHeader("ETag", changed ? '"new"' : '"old"');
    if (
      range &&
      (mode !== "whole" || stopped) &&
      !(stopped && (mode === "ignored" || (changed && validator === '"old"')))
    ) {
      res.statusCode = 206;
      res.setHeader("Content-Range", `bytes ${start}-${end - 1}/${data.length}`);
    } else {
      start = 0;
      end = data.length;
    }
    res.setHeader("Content-Length", end - start);
    if (!stopped && start === 0) {
      stopped = true;
      res.setHeader("Connection", "close");
      res.end(mode === "changed" || mode === "splice" ? Buffer.alloc(cut) : data.subarray(0, cut));
      return;
    }
    if (stopped) requests.push({ range, validator, bytes: end - start });
    res.end(data.subarray(start, end));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(root, { force: true, recursive: true });
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tool.zip`;
  const file = { sha256: hash(binary), bytes: binary.length };
  if (piece === "model") {
    const manifest = {
      id: "test",
      revision: "v1",
      files: [{ ...file, path: "weights", urls: [url] }],
    };
    return {
      modelsDir,
      requests,
      target: join(modelsDir, "test", "weights"),
      run: () => setupModel({ modelsDir, manifest }),
    };
  }
  if (piece === "ffmpeg") {
    const pins = structuredClone(BASELINE_PINS);
    const platform = { platform: "linux", arch: "x64" };
    pins.ffmpeg.builds["linux-x64"] = {
      ...file,
      url,
      archiveSha256: hash(data),
      entry: "bin/tool",
    };
    return {
      modelsDir,
      requests,
      target: installedFfmpegPath(modelsDir, platform, pins),
      run: () => setupFfmpeg(modelsDir, pins, pinnedDownload(modelsDir), platform),
    };
  }
  const original = { ...cudaHost };
  const packages = cudaPackages.splice(0, cudaPackages.length, {
    url,
    sha256: hash(data),
    bytes: data.length,
    files: [{ ...file, name: "tool" }],
  });
  t.after(() => {
    Object.assign(cudaHost, original);
    cudaPackages.splice(0, cudaPackages.length, ...packages);
  });
  Object.assign(cudaHost, {
    platform: "linux",
    arch: "x64",
    driver: () => true,
    card: () => true,
    dependency: () => false,
    package: () => ({ dir: root, version: "1.31.1" }),
    checkProvider() {
      throw Error("missing");
    },
  });
  await writeFile(join(root, "libonnxruntime.so.1"), "runtime");
  return {
    modelsDir,
    requests,
    target: join(modelsDir, "cuda", "1.31.1", "tool"),
    run: () => installCuda({ modelsDir, media: false }),
  };
}

for (const piece of ["model", "ffmpeg", "cuda"]) {
  for (const mode of ["resume", "ignored", "changed"]) {
    test(`${piece} counts bytes after interruption (${mode})`, async (t) => {
      const { modelsDir, requests, target, run } = await fixture(t, piece, mode);
      await assert.rejects(run());
      if (piece !== "cuda") await writeFile(target + ".2147483647.123.part", "old");
      if (piece === "ffmpeg")
        await writeFile(join(target, "..", "tool.zip.2147483647.123.part"), "old");
      await run();
      const total = piece === "model" ? binary.length : archive.length;
      assert.deepEqual(requests, [
        {
          range: `bytes=${cut}-${piece === "cuda" ? total - 1 : ""}`,
          validator: '"old"',
          bytes: mode === "resume" ? total - cut : total,
        },
      ]);
      assert.deepEqual(await readFile(target), binary);
      assert.deepEqual(
        (await readdir(modelsDir, { recursive: true })).filter((name) =>
          /\.parts?(\.validator)?$/.test(name),
        ),
        [],
      );
    });
  }
}

test("a bad splice fails the pin and restarts once", async (t) => {
  const { requests, target, run } = await fixture(t, "model", "splice");
  await assert.rejects(run());
  await run();
  assert.deepEqual(
    requests.map((r) => r.bytes),
    [binary.length - cut, binary.length],
  );
  assert.deepEqual(await readFile(target), binary);
});

test("two setups share the interrupted prefix and leave live legacy writers alone", async (t) => {
  const { requests, target, run } = await fixture(t, "model", "resume");
  await assert.rejects(run());
  const active = target + "." + process.pid + ".456.part";
  await writeFile(active, "live");
  await Promise.all([run(), run()]);
  assert.deepEqual(
    requests.map((r) => r.bytes),
    [binary.length - cut],
  );
  assert.deepEqual(await readFile(target), binary);
  await writeFile(target + ".2147483647.456.part", "dead");
  await run();
  await assert.rejects(readFile(target + ".2147483647.456.part"), { code: "ENOENT" });
  assert.equal(await readFile(active, "utf8"), "live");
});

test("an interrupted whole CUDA package resumes before ZIP extraction", async (t) => {
  const { requests, target, run } = await fixture(t, "cuda", "whole");
  await assert.rejects(run());
  await run();
  assert.deepEqual(requests, [
    {
      range: `bytes=${cut}-${archive.length - 1}`,
      validator: '"old"',
      bytes: archive.length - cut,
    },
  ]);
  assert.deepEqual(await readFile(target), binary);
});

test("concurrent FFmpeg setups share one archive through extraction", async (t) => {
  const { requests, target, run } = await fixture(t, "ffmpeg", "resume");
  await assert.rejects(run());
  await Promise.all([run(), run()]);
  assert.deepEqual(
    requests.map((r) => r.bytes),
    [archive.length - cut],
  );
  assert.deepEqual(await readFile(target), binary);
});

test("a rejected suffix starts a new full request", async (t) => {
  const { requests, target, run } = await fixture(t, "model", "rejected");
  await assert.rejects(run());
  await run();
  assert.deepEqual(requests, [
    { range: `bytes=${cut}-`, validator: '"old"', bytes: 0 },
    { range: undefined, validator: undefined, bytes: binary.length },
  ]);
  assert.deepEqual(await readFile(target), binary);
});

test("CUDA retries without Range when the server rejects the suffix", async (t) => {
  const { requests, target, run } = await fixture(t, "cuda", "rejected");
  await assert.rejects(run());
  await run();
  assert.deepEqual(requests, [
    { range: `bytes=${cut}-${archive.length - 1}`, validator: '"old"', bytes: 0 },
    { range: undefined, validator: undefined, bytes: archive.length },
  ]);
  assert.deepEqual(await readFile(target), binary);
});

test("a model resumes an abandoned legacy prefix without a validator", async (t) => {
  const { requests, target, run } = await fixture(t, "model", "resume");
  await assert.rejects(run());
  const legacy = target + ".2147483647.123.part";
  await rename(target + ".part", legacy);
  await rm(target + ".part.validator");
  await run();
  assert.deepEqual(requests, [
    { range: `bytes=${cut}-`, validator: undefined, bytes: binary.length - cut },
  ]);
  assert.deepEqual(await readFile(target), binary);
  await assert.rejects(readFile(legacy), { code: "ENOENT" });
});
