import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { zipSync } from "fflate";
import { BASELINE_PINS, installedFfmpegPath, setupFfmpeg } from "../../src/baseline.ts";
import { cudaHost, installCuda } from "../../src/cuda.ts";
import { cudaPackages, cudnnPackage, extractCuda } from "../../src/cuda-files.ts";
import { pinnedDownload } from "../../src/download.ts";
import { hold } from "../../src/ledger-lock.ts";
import { setupModel } from "../../src/setup.ts";

const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const binary = Buffer.alloc(32768, 17);
const cut = 8192;
const archive = Buffer.from(zipSync({ "bin/tool": binary }, { level: 0 }));

async function fixture(
  t: TestContext,
  piece: string,
  mode: string,
  zip = archive,
  member = binary,
) {
  const root = await mkdtemp(join(tmpdir(), "setup-resume-"));
  const modelsDir = join(root, "models");
  const data = piece === "model" ? binary : zip;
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
    const mirror = req.url === "/mirror";
    const changed = mirror || (stopped && mode === "changed");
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
    if (mirror) {
      requests.push({ range, validator, bytes: 4096 });
      res.setHeader("Connection", "close");
      res.end(data.subarray(start, start + 4096));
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
  const file = { sha256: hash(member), bytes: member.length };
  if (piece === "model") {
    const manifest = {
      id: "test",
      revision: "v1",
      files: [
        {
          ...file,
          path: "weights",
          urls: mode === "mirror" ? [url, new URL("/mirror", url).href] : [url],
        },
      ],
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
  const active = target + "." + process.pid + "." + Date.now() + ".part";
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

test("mirror validators stay with their URL across two interrupted transfers", async (t) => {
  const { run, requests, target } = await fixture(t, "model", "mirror");
  await assert.rejects(run());
  await run();
  assert.deepEqual(requests, [
    { range: `bytes=${cut}-`, validator: undefined, bytes: 4096 },
    { range: `bytes=${cut + 4096}-`, validator: undefined, bytes: binary.length - cut - 4096 },
  ]);
  assert.deepEqual(await readFile(target), binary);
});

for (const piece of ["model", "ffmpeg"]) {
  test(`${piece} reclaims a partial from a previous process with our PID`, async (t) => {
    const { run, target } = await fixture(t, piece, "resume");
    await assert.rejects(run());
    await run();
    const stale =
      target + "." + process.pid + "." + (Math.floor(performance.timeOrigin) - 1) + ".part";
    await writeFile(stale, "stale");
    await run();
    await assert.rejects(readFile(stale), { code: "ENOENT" });
  });

  test(`${piece} skips locks on clean hits`, async (t) => {
    const { run, modelsDir } = await fixture(t, piece, "resume");
    await assert.rejects(run());
    await run();
    // A file in place of the lock directory prevents writes even when running as root.
    const locks = join(modelsDir, ".downloads");
    await rm(locks, { recursive: true });
    await writeFile(locks, "");
    await run();
    if (piece === "model")
      await pinnedDownload(modelsDir)({
        path: "test/weights",
        sha256: hash(binary),
        version: "v1",
        urls: [],
      });
  });
}

test("CUDA removes old stages and caches only under their runtime lock", async (t) => {
  const { run, modelsDir } = await fixture(t, "cuda", "resume");
  await assert.rejects(run());
  const root = join(modelsDir, "cuda");
  const old = join(root, "1.30.0");
  const stage = join(old, ".install-aBc123");
  const cache = join(root, `.1.30.0-${hash(archive)}.parts`);
  const obsolete = join(root, `.1.31.1-${hash(binary)}.parts`);
  for (const dir of [stage, cache, obsolete]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "partial"), "bytes");
  }
  await writeFile(join(old, "installed"), "keep");
  const lock = hold(join(root, "1.30.0.lock"));
  assert.ok(lock);
  try {
    await run();
    for (const dir of [stage, cache]) assert.deepEqual(await readdir(dir), ["partial"]);
  } finally {
    lock.release();
  }
  await run();
  for (const dir of [stage, cache, obsolete])
    await assert.rejects(readdir(dir), { code: "ENOENT" });
  assert.deepEqual(await readdir(old), ["installed"]);
});

test("CUDA keeps resumed bytes when the extraction destination fails", async (t) => {
  const { run, requests, modelsDir, target } = await fixture(t, "cuda", "resume");
  await assert.rejects(run());
  const cache = join(modelsDir, "cuda", `.1.31.1-${hash(archive)}.parts`);
  await writeFile(target, "existing");
  await assert.rejects(
    extractCuda(cudaPackages[0]!, new Map([["tool", target]]), () => {}, cache),
    { code: "EEXIST" },
  );
  assert.equal(await readFile(target, "utf8"), "existing");
  await run();
  assert.deepEqual(
    requests.map((r) => r.bytes),
    [archive.length - cut],
  );
  assert.deepEqual(await readFile(target), binary);
});

async function interruptedCudnn(t: TestContext, system: boolean) {
  const setup = await fixture(t, "cuda", "resume");
  const original = { ...cudnnPackage };
  t.after(() => {
    Object.assign(cudnnPackage, original);
  });
  Object.assign(cudnnPackage, cudaPackages[0]);
  const dir = join(setup.modelsDir, "cuda", "1.31.1");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "text"), binary);
  cudaPackages[0] = {
    ...cudaPackages[0]!,
    sha256: hash(binary),
    files: [{ name: "text", sha256: hash(binary), bytes: binary.length }],
  };
  cudaHost.cudnn = () => false;
  if (system) cudaHost.checkProvider = () => {};
  await assert.rejects(installCuda({ modelsDir: setup.modelsDir }));
  return setup;
}

test("full CUDA setup discards interrupted cuDNN when the system supplies it", async (t) => {
  const { modelsDir, requests } = await interruptedCudnn(t, false);
  cudaHost.cudnn = () => true;
  await installCuda({ modelsDir });
  assert.deepEqual(requests, []);
  assert.ok(!(await readdir(join(modelsDir, "cuda"))).some((name) => name.endsWith(".parts")));
});

test("CUDA discards an interrupted text package when the system supplies the provider", async (t) => {
  const { modelsDir, requests, run } = await fixture(t, "cuda", "resume");
  await assert.rejects(run());
  cudaHost.checkProvider = () => {};
  await run();
  assert.deepEqual(requests, []);
  assert.ok(!(await readdir(join(modelsDir, "cuda"))).some((name) => name.endsWith(".parts")));
});

for (const system of [false, true]) {
  test(`text-only CUDA setup preserves interrupted cuDNN (system provider: ${system})`, async (t) => {
    const { modelsDir, requests, target, run } = await interruptedCudnn(t, system);
    await run();
    await installCuda({ modelsDir });
    assert.deepEqual(requests, [
      {
        range: `bytes=${cut}-${archive.length - 1}`,
        validator: '"old"',
        bytes: archive.length - cut,
      },
    ]);
    assert.deepEqual(await readFile(target), binary);
    assert.ok(!(await readdir(join(modelsDir, "cuda"))).some((name) => name.endsWith(".parts")));
  });
}

for (const [damage, header] of [
  ["incomplete", 0], // Clear BFINAL so zlib expects another block.
  ["invalid", 7], // Set BTYPE to the reserved value 3.
] as const) {
  test(`CUDA restarts an ${damage} deflate stream after resuming`, async (t) => {
    // Incompressible bytes produce a single stored block inside the deflate stream.
    const member = createHash("shake256", { outputLength: 16384 }).digest();
    const zip = Buffer.from(zipSync({ "bin/tool": member }));
    const { modelsDir, requests, target, run } = await fixture(t, "cuda", "resume", zip, member);
    await assert.rejects(run());
    const part = join(modelsDir, "cuda", `.1.31.1-${hash(zip)}.parts`, `0-${zip.length}.part`);
    const prefix = await readFile(part);
    const offset = 30 + prefix.readUInt16LE(26) + prefix.readUInt16LE(28);
    assert.equal(prefix[offset], 1);
    prefix[offset] = header;
    await writeFile(part, prefix);
    await run();
    assert.deepEqual(
      requests.filter((r) => r.bytes >= cut).map((r) => r.bytes),
      [zip.length - cut, zip.length],
    );
    assert.deepEqual(await readFile(target), member);
  });
}
