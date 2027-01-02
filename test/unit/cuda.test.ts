import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  truncate,
  watch,
  writeFile,
} from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { speechModels } from "@clockgrove/groveconvert/media";
import { zipSync } from "fflate";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer, sandboxesStdio } from "../../src/mcp.ts";
import { type SetupBaselineOptions, setupBaseline } from "../../src/baseline.ts";
import { build, main } from "../../src/cli.ts";
import { cudaHost, cudaInstalled } from "../../src/cuda.ts";
import { cudaPackages, cudnnPackage } from "../../src/cuda-files.ts";
import { modelSession, readProviders } from "../../src/device.ts";
import { folderStatus, installCuda, openIndex, probeCuda, withDevice } from "../../src/index.ts";
import { GTE_RERANKER_MANIFEST } from "../../src/model-manifest.ts";
import { modelIsInstalled } from "../../src/setup.ts";
import { loadEmbedder, setup, mcpSetup } from "../../src/surface.ts";
import { loadSpeech } from "../../src/speech.ts";
import { hold } from "../../src/ledger-lock.ts";

const runtime = "libonnxruntime.so.1";
const provider = "libonnxruntime_providers_cuda.so";
const shared = "libonnxruntime_providers_shared.so";
const preload = [
  "libcudart.so.13",
  "libcublasLt.so.13",
  "libcublas.so.13",
  "libcurand.so.10",
  runtime,
];
const names = [...preload, shared, provider];
// A process looks for cuDNN once for each models folder. Another spelling of its path starts afresh.
let starts = 0;
const restarted = (modelsDir: string) => modelsDir + "/.".repeat(++starts);
const hash = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "cuda-"));
  const modelsDir = join(root, "models");
  const original = structuredClone(cudaPackages);
  const media = structuredClone(cudnnPackage);
  const host = { ...cudaHost };
  t.after(async () => {
    Object.assign(cudaHost, host);
    Object.assign(cudnnPackage, media);
    cudaPackages.splice(0, cudaPackages.length, ...original);
    await rm(root, { force: true, recursive: true });
  });
  await writeFile(join(root, runtime), "runtime");
  const loaded: string[] = [];
  const checked: string[] = [];
  Object.assign(cudaHost, {
    platform: "linux",
    arch: "x64",
    driver: () => true,
    card: () => true,
    cudnn: () => false,
    dependency: () => false,
    package: () => ({ dir: root, version: "1.31.1", imported: false }),
    checkProvider(path: string) {
      if (!existsSync(path))
        throw Error(
          `dlopen failed: ${path}: cannot open shared object file: No such file or directory`,
        );
      checked.push(basename(path));
    },
    load(path: string) {
      if (!existsSync(path)) throw Error(path);
      loaded.push(basename(path));
    },
  });
  const archives = new Map<string, Buffer>();
  for (const pkg of [...cudaPackages, cudnnPackage]) {
    const files: Record<string, Uint8Array> = { ignore: new Uint8Array(3000) };
    for (const f of pkg.files) {
      const data = Buffer.from(f.name.repeat(20));
      files[(pkg.prefix ?? "nvidia/cu13/lib/") + f.name] = data;
      f.bytes = data.length;
      f.sha256 = hash(data);
    }
    const data = Buffer.from(zipSync(files));
    pkg.bytes = data.length;
    pkg.sha256 = hash(data);
    archives.set(pkg.url, data);
  }
  const requests: string[] = [];
  const state = { interrupt: false, whole: false };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push(url);
    const data = archives.get(url);
    assert.ok(data);
    if (state.whole) return new Response(new Uint8Array(data));
    const range = new Headers(init.headers).get("range") ?? "";
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
    assert.ok(a && b);
    const chunk = data.subarray(Number(a), Number(b) + 1);
    return new Response(
      new Uint8Array(
        state.interrupt && chunk.readUInt32LE(0) === 0x04034b50 ? chunk.subarray(0, 32) : chunk,
      ),
      { status: 206, headers: { "Content-Range": `bytes ${a}-${b}/${data.length}` } },
    );
  });
  const cli = async (...args: string[]) => {
    let output = "";
    const add = (s: string) => {
      output += s;
    };
    const code = await main(["--models", modelsDir, ...args], { stdout: add, stderr: add });
    return { code, output };
  };
  return { modelsDir, root, loaded, checked, requests, state, cli };
}

test("a model with convolutions tries CUDA only with cuDNN", async (t) => {
  const { root, modelsDir } = await fixture(t);
  await mkdir(modelsDir);
  await writeFile(join(root, provider), "provider of the system");
  const warn = t.mock.method(console, "warn", () => {});
  const tried: string[] = [];
  const pictures = () =>
    withDevice("auto", () =>
      modelSession(
        restarted(modelsDir),
        "siglip2",
        async (device) => {
          tried.push(device);
          return device;
        },
        undefined,
        true,
      ),
    );
  cudaHost.cudnn = () => false;
  const session = pictures();
  assert.deepEqual(await Promise.all([session.run((p) => p), session.run((p) => p)]), [
    "cpu",
    "cpu",
  ]);
  assert.deepEqual(
    warn.mock.calls.map((c) => c.arguments),
    [["siglip2: no libcudnn.so for its convolutions, using the CPU"]],
  );
  cudaHost.cudnn = () => true;
  assert.equal(await pictures().run((p) => p), "cuda");
  assert.deepEqual(tried, ["cpu", "cuda"]);
});

function baseline(modelsDir: string): SetupBaselineOptions {
  const data = Buffer.from("fixture");
  const file = { bytes: data.length, sha256: hash(data) };
  const model = (id: string) => ({
    id,
    repo: id,
    revision: "b".repeat(40),
    files: [{ path: "weights", ...file }],
  });
  async function write(path: string) {
    const dest = join(modelsDir, path);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
    return dest;
  }
  return {
    modelsDir,
    platform: { platform: "linux", arch: "x64" },
    ffmpeg: process.execPath,
    pins: {
      models: {
        siglip2: model("image"),
        text: model("text"),
        clap: model("audio"),
        reranker: model("rank"),
        speech: [model("speech")],
      },
      browser: { version: "1", builds: { "linux-x64": { executable: "shell", ...file } } },
    },
    download: ({ path }) => write(path),
    installBrowser: async () => {
      await write("browsers/shell");
    },
  };
}

async function runSetup(modelsDir: string, ...flags: string[]) {
  let output = "";
  const append = (line: string) => {
    output += line;
  };
  const { pins, platform, installBrowser, download, ffmpeg } = baseline(modelsDir);
  const command = build({ stdout: append, stderr: append }, (options, progress, choice, seams) =>
    setup({ ...options, ffmpeg }, progress, choice, {
      pins,
      platform,
      installBrowser,
      download,
      ...seams,
    }),
  );
  await command.parseAsync(["--models", modelsDir, "setup", ...flags], { from: "user" });
  return output;
}

test("plain setup detects NVIDIA before downloading both sets and reuses them", async (t) => {
  const { modelsDir, requests, root, cli } = await fixture(t);
  const output = await runSetup(modelsDir);
  assert.match(output, /NVIDIA card detected.*1121 MB[\s\S]*Downloading libonnxruntime/);
  assert.match(output, /cuda: installed/);
  assert.deepEqual(new Set(requests), new Set([...cudaPackages, cudnnPackage].map((p) => p.url)));
  requests.length = 0;
  assert.doesNotMatch(await runSetup(modelsDir), /Downloading/);
  assert.deepEqual(requests, []);
  const status = await cli("--state", root, "--folder", root, "--embedder", "scripted", "status");
  assert.match(status.output, /baseline cuda: installed/);
  await rm(join(modelsDir, "cuda", "1.31.1", "libcudnn.so.9"));
  const missing = await cli("--state", root, "--folder", root, "--embedder", "scripted", "status");
  assert.match(missing.output, /baseline cuda: missing/);
  await runSetup(modelsDir);
  assert.deepEqual(new Set(requests), new Set([cudnnPackage.url]));
});

test("setup reuses only matching files from an earlier runtime folder", async (t) => {
  const { modelsDir, requests } = await fixture(t);
  const old = join(modelsDir, "cuda", "1.30.0");
  await mkdir(old, { recursive: true });
  for (const name of names)
    await writeFile(
      join(old, name),
      name === provider || name === shared ? Buffer.alloc(name.length * 20) : name.repeat(20),
    );
  const output = await runSetup(modelsDir);
  assert.match(output, /637 MB/);
  assert.deepEqual(new Set(requests), new Set([cudaPackages[0]!.url, cudnnPackage.url]));
  assert.equal(await cudaInstalled(modelsDir), true);
  requests.length = 0;
  await runSetup(modelsDir);
  assert.deepEqual(requests, []);
});

test("setup takes the provider npm brought, and downloads it where the bytes differ", async (t) => {
  const { modelsDir, root, requests } = await fixture(t);
  cudaHost.checkProvider = () => {
    throw Error("libcublas.so.13: cannot open shared object file");
  };
  for (const name of [provider, shared]) await writeFile(join(root, name), name.repeat(20));
  const output = await runSetup(modelsDir);
  assert.match(output, /892 MB/);
  assert.equal(requests.includes(cudaPackages[0]!.url), false);
  assert.equal(await cudaInstalled(modelsDir), true);

  const other = join(root, "other");
  await writeFile(join(root, provider), Buffer.alloc(provider.length * 20));
  await runSetup(other);
  assert.ok(requests.includes(cudaPackages[0]!.url));
  assert.equal(await cudaInstalled(other), true);
});

// Each private runtime stays bound to its directory for the life of its module.
async function freshProbe(modelsDir: string) {
  const fresh = await import(`../../src/cuda.ts?dir=${encodeURIComponent(modelsDir)}`);
  Object.assign(fresh.cudaHost, cudaHost);
  return fresh.probeCuda(modelsDir);
}

test("a private provider uses system CUDA dependencies at setup and inference", async (t) => {
  const { modelsDir, requests, loaded } = await fixture(t);
  cudaHost.dependency = () => true;
  cudaHost.cudnn = () => true;
  assert.match(await runSetup(modelsDir), /229 MB/);
  assert.deepEqual(new Set(requests), new Set([cudaPackages[0]!.url]));
  assert.equal(await cudaInstalled(modelsDir), true);
  assert.deepEqual(await freshProbe(modelsDir), { available: true, source: "models", media: true });
  assert.deepEqual(loaded, [runtime]);
  requests.length = 0;
  cudaHost.dependency = (name) => name !== "libcurand.so.10";
  await runSetup(modelsDir);
  assert.deepEqual(new Set(requests), new Set([cudaPackages.at(-1)!.url]));
});

test("a failed cuDNN download keeps text usable and retries only cuDNN", async (t) => {
  const { modelsDir, requests } = await fixture(t);
  const file = cudnnPackage.files[0]!;
  const digest = file.sha256;
  file.sha256 = "0".repeat(64);
  const output = await runSetup(modelsDir);
  assert.match(output, /ready: true\nMissing cuDNN files.*Wrong SHA-256/);
  assert.deepEqual(await freshProbe(modelsDir), {
    available: true,
    source: "models",
    media: false,
  });
  requests.length = 0;
  file.sha256 = digest;
  assert.match(await runSetup(modelsDir), /408 MB/);
  assert.deepEqual(new Set(requests), new Set([cudnnPackage.url]));
});

test("setup skips NVIDIA without local models, by choice, on another architecture or without a card", async (t) => {
  const { modelsDir, requests } = await fixture(t);
  for (const flag of ["--no-cuda", "--no-local-models"])
    assert.doesNotMatch(await runSetup(modelsDir, flag), /cuda|nvidia/i);
  cudaHost.arch = "arm64";
  await assert.rejects(installCuda({ modelsDir }), /Linux x64/);
  assert.doesNotMatch(await runSetup(modelsDir), /cuda|nvidia/i);
  cudaHost.arch = "x64";
  cudaHost.card = () => false;
  assert.doesNotMatch(await runSetup(modelsDir), /cuda|nvidia/i);
  cudaHost.driver = () => false;
  await assert.rejects(installCuda({ modelsDir }), /NVIDIA driver/);
  assert.equal((await probeCuda(modelsDir)).available, false);
  assert.equal(existsSync(join(modelsDir, "cuda")), false);
  assert.deepEqual(requests, []);
});

test("setup reuses the system provider and cuDNN independently", async (t) => {
  const { modelsDir, requests, root, loaded, checked } = await fixture(t);
  await writeFile(join(root, provider), "system");
  cudaHost.cudnn = () => true;
  const result = await setupBaseline(baseline(modelsDir));
  assert.equal(result.pieces.cuda?.installed, true);
  assert.deepEqual(requests, []);
  assert.deepEqual(checked, [provider]);
  assert.deepEqual(loaded, []);
  cudaHost.cudnn = () => false;
  assert.deepEqual(await probeCuda(modelsDir), { available: true, source: "system", media: false });
  assert.match(await runSetup(modelsDir), /408 MB/);
  assert.deepEqual(new Set(requests), new Set([cudnnPackage.url]));
  requests.length = 0;
  await rm(join(root, provider));
  cudaHost.cudnn = () => true;
  await rm(join(modelsDir, "cuda"), { recursive: true });
  assert.match(await runSetup(modelsDir), /713 MB/);
  assert.deepEqual(new Set(requests), new Set(cudaPackages.map((p) => p.url)));
});

test("failed NVIDIA download leaves setup ready and text on the CPU", async (t) => {
  const { modelsDir, state } = await fixture(t);
  state.interrupt = true;
  const output = await runSetup(modelsDir);
  assert.match(
    output.trim(),
    /cuda: missing\nready: true\nMissing CUDA.*Incomplete CUDA package range.*CPU.*retry\.$/,
  );
  t.mock.method(console, "warn", () => {});
  const session = withDevice("auto", () => modelSession(modelsDir, "text", async (p) => p));
  assert.equal(await session.run((p) => p), "cpu");
});

test("MCP setup and library setup share the CUDA opt-out and default", async (t) => {
  const { modelsDir, root, requests } = await fixture(t);
  const options = baseline(modelsDir);
  assert.equal((await setupBaseline({ ...options, cuda: false })).pieces.cuda, undefined);
  const server = createMcpServer(
    {
      folder: root,
      index: async () => assert.fail(),
      setup: mcpSetup({ models: modelsDir, ffmpeg: process.execPath }, options),
    },
    { sandbox: sandboxesStdio() },
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const call = async (args: { cuda?: boolean }) => {
      const result = await client.callTool({ name: "setup", arguments: args });
      assert.notEqual(result.isError, true);
      return result.structuredContent as unknown as Awaited<ReturnType<typeof setupBaseline>>;
    };
    assert.equal((await call({ cuda: false })).pieces.cuda, undefined);
    assert.deepEqual(requests, []);
    assert.equal((await call({})).pieces.cuda?.installed, true);
    assert.deepEqual(new Set(requests), new Set([...cudaPackages, cudnnPackage].map((p) => p.url)));
  } finally {
    await client.close();
    await server.close();
  }
});

test("system CUDA distinguishes a missing library from the unbound provider host", async (t) => {
  const { modelsDir } = await fixture(t);
  cudaHost.checkProvider = () => {
    throw Error(
      "dlopen failed: libcublasLt.so.13: cannot open shared object file: No such file or directory",
    );
  };
  assert.deepEqual(await probeCuda(modelsDir), {
    available: false,
    media: false,
    reason: "libcublasLt.so.13 could not load",
  });
  cudaHost.checkProvider = () => {
    throw Error(
      "dlopen failed: /…/libonnxruntime_providers_cuda.so: undefined symbol: Provider_GetHost",
    );
  };
  assert.deepEqual(await probeCuda(modelsDir), { available: true, source: "system", media: false });
});

test("words find keeps the automatic GTE graph unless the device is explicit", async (t) => {
  const { cli, root } = await fixture(t);
  cudaHost.checkProvider = () => {};
  const original = process.env.GROVEINDEX_DEVICE;
  delete process.env.GROVEINDEX_DEVICE;
  t.after(() => {
    if (original !== undefined) process.env.GROVEINDEX_DEVICE = original;
  });
  const graph = async (...options: string[]) => {
    const { code, output } = await cli(
      "--folder",
      root,
      "--state",
      root,
      "--json",
      "find",
      "lease",
      "--reranker",
      GTE_RERANKER_MANIFEST.id,
      ...options,
    );
    assert.equal(code, 1, output);
    const { error } = JSON.parse(output);
    assert.equal(error.code, "model_missing");
    return error.details.missing.filter((file: string) => file.endsWith(".onnx"));
  };
  assert.deepEqual(await graph(), ["onnx/model_fp16.onnx"]);
  assert.deepEqual(await graph("--device", "cpu"), ["onnx/model.onnx"]);
});

test("GTE setup checks the graph the CUDA probe selects for inference", async (t) => {
  const { modelsDir } = await fixture(t);
  const data = Buffer.from("graph");
  const manifest = {
    ...GTE_RERANKER_MANIFEST,
    files: GTE_RERANKER_MANIFEST.files
      .filter((file) => file.path.endsWith(".onnx"))
      .map((file) => ({ ...file, sha256: hash(data) })),
  };
  cudaHost.checkProvider = () => {};
  for (const available of [false, true]) {
    cudaHost.driver = () => available;
    const dir = join(modelsDir, String(available));
    const folder = join(dir, manifest.id, "onnx");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, available ? "model_fp16.onnx" : "model.onnx"), data);
    await withDevice("auto", async () => {
      assert.equal(await modelIsInstalled(dir, manifest), true);
      const session = modelSession(dir, "reranker", async (device) => device);
      assert.equal(await session.run((device) => device), available ? "cuda" : "cpu");
    });
  }
});

test("a changed digest or interrupted package publishes no files and a retry succeeds", async (t) => {
  const { modelsDir, state } = await fixture(t);
  const file = cudaPackages.at(-1)!.files[0]!;
  const digest = file.sha256;
  file.sha256 = "0".repeat(64);
  await assert.rejects(installCuda({ modelsDir }), /Wrong SHA-256 for libcurand/);
  const dir = join(modelsDir, "cuda", "1.31.1");
  assert.deepEqual(await readdir(dir), []);
  file.sha256 = digest;
  state.interrupt = true;
  await assert.rejects(installCuda({ modelsDir }), /Incomplete CUDA package range/);
  assert.deepEqual(await readdir(dir), []);
  state.interrupt = false;
  state.whole = true;
  const progress: string[] = [];
  await installCuda({ modelsDir, onProgress: (m) => progress.push(m) });
  assert.equal(progress.length, 15);
  assert.equal(await cudaInstalled(modelsDir), true);
});

test("a retry cleans up a killed install but leaves a live install alone", async (t) => {
  const { modelsDir, requests } = await fixture(t);
  const { dir } = await installCuda({ modelsDir, media: false });
  requests.length = 0;
  const stage = await mkdtemp(join(dir, ".install-"));
  await writeFile(join(stage, provider), "partial");
  const lock = hold(join(dirname(dir), "1.31.1.lock"));
  assert.ok(lock);
  try {
    await assert.rejects(installCuda({ modelsDir, media: false }), /already in progress/);
    assert.equal(await readFile(join(stage, provider), "utf8"), "partial");
  } finally {
    lock.release();
  }
  await installCuda({ modelsDir, media: false });
  assert.deepEqual((await readdir(dir)).sort(), [...names].sort());
  assert.deepEqual(requests, []);
});

test("CUDA media installs only missing members and gates pictures and sounds on all seven", async (t) => {
  const { modelsDir, root, cli, requests, loaded } = await fixture(t);
  await installCuda({ modelsDir, media: false });
  assert.equal(requests.includes(cudnnPackage.url), false);
  requests.length = 0;
  const { dir } = await installCuda({ modelsDir });
  const media = [
    "libcudnn.so.9",
    "libcudnn_graph.so.9",
    "libcudnn_engines_precompiled.so.9",
    "libcudnn_engines_runtime_compiled.so.9",
    "libcudnn_engines_tensor_ir.so.9",
    "libcudnn_heuristic.so.9",
    "libcudnn_ops.so.9",
  ];
  assert.deepEqual((await readdir(dir)).sort(), [...names, ...media].sort());
  assert.deepEqual(new Set(requests), new Set([cudnnPackage.url]));
  requests.length = 0;
  await installCuda({ modelsDir, media: true });
  assert.deepEqual(requests, []);

  const args = ["--state", root, "--folder", root, "--embedder", "scripted", "status"];
  const card = t.mock.method(cudaHost, "card");
  for (const device of ["auto", "cpu"]) {
    const status = await cli(...args, "--device", device, "--json");
    assert.equal(status.code, 0, status.output);
    assert.equal(JSON.parse(status.output).baseline.pieces.cuda.installed, true);
    assert.deepEqual(loaded, []);
  }

  // Open the lazy local image space without requiring the default text model.
  const index = await openIndex({
    backend: "local",
    dir: join(root, "local"),
    fields: {},
    embedder: await loadEmbedder({ models: modelsDir }),
  });
  t.after(() => index.close());
  const status = () => folderStatus(index, root, { models: modelsDir, state: root });
  assert.equal((await withDevice("cpu", status)).cudaMedia, false);
  assert.equal(card.mock.callCount(), 3);

  // Simulate a system CUDA provider without system cuDNN.
  await writeFile(join(root, provider), "provider");
  const warn = t.mock.method(console, "warn", () => {});
  const run = (key: "siglip2" | "clap" | "text") =>
    withDevice("auto", () =>
      modelSession(
        restarted(modelsDir),
        key,
        async (device) => device,
        undefined,
        key !== "text",
      ).run((p) => p),
    );
  for (const name of media) {
    await rm(join(dir, name));
    assert.deepEqual(await probeCuda(modelsDir), {
      available: true,
      source: "system",
      media: false,
    });
    warn.mock.resetCalls();
    assert.equal(await run("siglip2"), "cpu");
    assert.equal(await run("clap"), "cpu");
    assert.equal(await run("text"), "cuda");
    assert.deepEqual(
      warn.mock.calls.map((c) => c.arguments),
      ["siglip2", "clap"].map((key) => [`${key}: ${name} missing or wrong size, using the CPU`]),
    );
    assert.deepEqual(loaded, []);
    const progress: string[] = [];
    await installCuda({ modelsDir, media: true, onProgress: (m) => progress.push(m) });
    assert.deepEqual(
      progress.filter((m) => m.startsWith("Downloading")).map((m) => m.split(" ")[1]),
      [name],
    );
  }
  const graph = join(dir, media[1]!);
  await writeFile(graph, Buffer.alloc((await readFile(graph)).length));
  assert.equal(await run("clap"), "cpu");
  assert.deepEqual(loaded, []);
  await installCuda({ modelsDir, media: true });
  const load = cudaHost.load;
  cudaHost.load = (path) => {
    assert.equal(dirname(path), dir);
    if (path === graph) throw Error("load failure");
    load(path);
  };
  assert.equal(await run("siglip2"), "cpu");
  assert.equal(
    warn.mock.calls.at(-1)?.arguments[0],
    "siglip2: libcudnn_graph.so.9 could not load, using the CPU",
  );
  cudaHost.load = load;
  loaded.length = 0;
  assert.deepEqual(await probeCuda(modelsDir), { available: true, source: "system", media: true });
  assert.deepEqual(loaded, media);
  assert.equal(await run("siglip2"), "cuda");
  assert.equal(await run("clap"), "cuda");
  assert.deepEqual(loaded, media);
  card.mock.resetCalls();
  assert.equal(JSON.parse((await cli(...args, "--json")).output).cudaMedia, true);
  assert.match((await cli(...args)).output, /CUDA for pictures and sounds: available/);
  assert.equal(
    JSON.parse((await cli(...args, "--device", "cpu", "--json")).output).cudaMedia,
    false,
  );
  assert.equal(card.mock.callCount(), 3);
  card.mock.resetCalls();
  assert.equal((await withDevice("auto", status)).cudaMedia, true);
  assert.ok(card.mock.callCount() > 0);
  assert.deepEqual(loaded, media);
  await writeFile(graph, Buffer.alloc((await readFile(graph)).length));
  assert.equal(await run("clap"), "cpu");
  await rm(graph);
  assert.equal(JSON.parse((await cli(...args, "--json")).output).cudaMedia, false);
  assert.equal((await probeCuda(modelsDir)).media, false);
  cudaHost.cudnn = () => true;
  assert.equal((await probeCuda(modelsDir)).media, true);
});

test("cuDNN is loaded before the first model of any kind opens on the card", async (t) => {
  const { root, modelsDir, loaded } = await fixture(t);
  await installCuda({ modelsDir, media: true });
  await writeFile(join(root, provider), "provider of the system");
  loaded.length = 0;
  const open = (key: "text" | "siglip2") =>
    withDevice("auto", () =>
      modelSession(
        modelsDir,
        key,
        async (device) => {
          assert.deepEqual([device, loaded[0]], ["cuda", "libcudnn.so.9"]);
          return device;
        },
        undefined,
        key === "siglip2",
      ).run((p) => p),
    );
  assert.equal(await open("text"), "cuda");
  assert.equal(await open("siglip2"), "cuda");
});

test("text-only installCuda selects six members, reuses them and preloads the private runtime in order", async (t) => {
  const { modelsDir, root, requests, loaded, cli } = await fixture(t);
  const { dir } = await installCuda({ modelsDir, media: false });
  assert.deepEqual((await readdir(dir)).sort(), [...names].sort());
  assert.deepEqual((await readdir(root)).sort(), [runtime, "models"]);
  assert.deepEqual(new Set(requests), new Set(cudaPackages.map((p) => p.url)));
  requests.length = 0;
  await installCuda({ modelsDir, media: false });
  assert.deepEqual(requests, []);
  await writeFile(join(root, runtime), "updated");
  assert.deepEqual(await probeCuda(modelsDir), {
    available: false,
    media: false,
    reason: `${runtime} missing or differs from onnxruntime-node`,
  });
  await installCuda({ modelsDir, media: false });
  assert.equal(await readFile(join(dir, runtime), "utf8"), "updated");
  assert.deepEqual(requests, []);
  const file = join(dir, names[0]!);
  await rm(file);
  assert.equal(await cudaInstalled(modelsDir), false);
  assert.deepEqual(await probeCuda(modelsDir), {
    available: false,
    media: false,
    reason: "libcudart.so.13 missing or wrong SHA-256",
  });
  await installCuda({ modelsDir, media: false });
  assert.equal(new Set(requests).size, 1);
  const load = cudaHost.load;
  cudaHost.load = (path) => {
    if (basename(path) === "libcublasLt.so.13") throw Error("cannot load");
    load(path);
  };
  assert.deepEqual(await probeCuda(modelsDir), {
    available: false,
    media: false,
    reason: "libcublasLt.so.13 could not load",
  });
  cudaHost.load = load;
  loaded.length = 0;
  const session = withDevice("auto", () =>
    modelSession(modelsDir, "text", async (device) => {
      assert.deepEqual(loaded, preload);
      return device;
    }),
  );
  assert.equal(await session.run((p) => p), "cuda");
  assert.deepEqual(await probeCuda(modelsDir), { available: true, source: "models", media: false });
  assert.deepEqual(loaded, preload);
  const args = ["--state", root, "--folder", root, "--embedder", "scripted"];
  const status = await cli(...args, "status", "--json");
  assert.equal(status.code, 0, status.output);
  assert.equal(JSON.parse(status.output).cuda, true);
  assert.equal(JSON.parse(status.output).providers.text, "cuda");
  assert.equal(JSON.parse(status.output).cudaMedia, false);
  await installCuda({ modelsDir, media: true });
  assert.deepEqual(await probeCuda(modelsDir), { available: true, source: "models", media: true });
  for (const key of ["siglip2", "clap"] as const) {
    const session = withDevice("auto", () =>
      modelSession(restarted(modelsDir), key, async (p) => p, undefined, true),
    );
    assert.equal(await session.run((p) => p), "cuda");
  }
});

test("a missing CUDA dependency at inference identifies the file and records CPU", async (t) => {
  const { modelsDir } = await fixture(t);
  await mkdir(modelsDir);
  const warn = t.mock.method(console, "warn", () => {});
  const session = withDevice("auto", () =>
    modelSession(modelsDir, "siglip2", async (p) => p, { platform: "linux", arch: "x64" }),
  );
  assert.equal(
    await session.run((p) => {
      if (p === "cuda") throw Error("libcudnn.so.9: cannot open shared object file");
      return p;
    }),
    "cpu",
  );
  assert.deepEqual(
    warn.mock.calls.map((c) => c.arguments),
    [["siglip2: cuda failed (libcudnn.so.9), falling back to CPU"]],
  );
  assert.equal((await readProviders(modelsDir)).siglip2, "cpu");
});

test("Whisper keeps GroveConvert windowing on CPU fallback with made-up samples", async (t) => {
  const { modelsDir } = await fixture(t);
  const id = "whisper-large-v3-turbo";
  for (const file of speechModels[id].files) {
    const path = join(modelsDir, file.folder, file.path);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
    await truncate(path, file.bytes);
  }
  // Let GroveConvert load the transcriber and run its windows with a synthetic pipeline.
  const hooks = registerHooks({
    load(url, context, next) {
      if (!url.includes("/@huggingface/transformers/")) return next(url, context);
      return {
        shortCircuit: true,
        format: "module",
        source: `
        export const env = {};
        export function pipeline(task, path, options) {
          if (options.device !== "cpu") throw Error("expected CPU");
          return Object.assign(async () => ({ chunks: [{ timestamp: [0, 1], text: "one" }] }),
            { model: { generation_config: {} } });
        }
      `,
      };
    },
  });
  t.after(() => hooks.deregister());
  cudaHost.driver = () => false;
  const whisper = await withDevice("auto", () => loadSpeech(id, modelsDir));
  const events = watch(modelsDir, { signal: AbortSignal.timeout(5000) });
  const recorded = (async () => {
    for await (const event of events) if (event.filename === ".provider-whisper") return;
  })();
  const heard = await whisper.transcribe(
    { samples: new Float32Array(16000).fill(0.3), sampleRate: 16000 },
    { language: "en" },
  );
  assert.deepEqual(heard.segments, [{ startS: 0, endS: 1, text: "one" }]);
  await recorded;
  assert.equal((await readProviders(modelsDir)).whisper, "cpu");
});

test("setup remembers --no-rerank and installs only the CUDA graph when enabled", async (t) => {
  const { modelsDir } = await fixture(t);
  const folder = join(modelsDir, GTE_RERANKER_MANIFEST.id, "onnx");
  for (const flag of ["--no-cuda", "--no-local-models", "--no-rerank", undefined]) {
    await runSetup(modelsDir, ...(flag ? [flag] : []));
    assert.equal(existsSync(folder), false);
  }
  assert.match(
    await runSetup(modelsDir, "--rerank"),
    /gte-reranker-modernbert-base: installed .*300 MB/,
  );
  assert.deepEqual(await readdir(folder), ["model_fp16.onnx"]);
  await rm(folder, { recursive: true });
  assert.match(await runSetup(modelsDir), /gte-reranker-modernbert-base: installed .*300 MB/);
  assert.deepEqual(await readdir(folder), ["model_fp16.onnx"]);
});

test("optional ModernBERT download failure warns and keeps setup ready", async (t) => {
  const { modelsDir } = await fixture(t);
  const { pins, platform, installBrowser, download, ffmpeg } = baseline(modelsDir);
  let output = "";
  const command = build(
    {
      stdout: (line) => {
        output += line;
      },
      stderr: () => {},
    },
    (options, progress, choice, seams) =>
      setup({ ...options, ffmpeg }, progress, choice, {
        pins,
        platform,
        installBrowser,
        ...seams,
        download: async (file) => {
          if (file.path.startsWith(GTE_RERANKER_MANIFEST.id + "/")) throw Error("offline");
          return download!(file);
        },
      }),
  );
  await command.parseAsync(["--models", modelsDir, "setup"], { from: "user" });
  assert.match(output, /gte-reranker-modernbert-base: optional install failed .*offline/);
  assert.match(output, /ready: true/);
  assert.doesNotMatch(output, /gte-reranker-modernbert-base: installed/);
  assert.match(await runSetup(modelsDir), /gte-reranker-modernbert-base: installed/);
});
