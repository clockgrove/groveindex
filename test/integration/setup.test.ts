import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { zipSync } from "fflate";
import {
  BASELINE_PIECES,
  type BaselinePins,
  baselineReadiness,
  installedFfmpegPath,
  setupBaseline,
} from "../../src/baseline.ts";
import { browserChoiceFile, readBrowserChoice } from "../../src/web/setup.ts";
import { type PinnedDownload, pinnedDownload } from "../../src/download.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { isPinned, MODEL_MANIFEST, type ModelManifest } from "../../src/model-manifest.ts";
import { assertModelFiles, loadSiglip2 } from "../../src/siglip2.ts";
import { modelFolder, setupModel, setupModels } from "../../src/setup.ts";
import { speechModels } from "@clockgrove/groveconvert/media";
import { chooseSpeech, chosenSpeech, speechManifests } from "../../src/speech.ts";
import { mcpSession } from "../../src/mcp-session.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { BaselineReadiness } from "../../src/contract/baseline.ts";
import { serverScope } from "../../src/sandbox.ts";
import { createMcpServer } from "../../src/mcp.ts";
import { installedAudioModels, mcpSetup, setup } from "../../src/surface.ts";
import { CLAP_MANIFEST } from "../../src/model-manifest.ts";

const REV = "a".repeat(40);
const contents: Record<string, string> = {
  "config.json": '{"a":1}',
  "onnx/vision_model.onnx": "vision-bytes",
  "onnx/text_model_int8.onnx": "text-bytes",
};
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function serve(
  handler: (path: string) => string | undefined,
): Promise<{ server: Server; base: string; hits: string[] }> {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const body = handler(req.url ?? "");
    if (body === undefined) {
      res.statusCode = 503;
      res.end();
    } else res.end(body);
  });
  return new Promise((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits }),
    ),
  );
}

const servers: Server[] = [];
after(() => servers.forEach((s) => s.close()));

async function fixture(
  primary: (p: string) => string | undefined,
  mirror: (p: string) => string | undefined,
) {
  const p = await serve(primary);
  const m = await serve(mirror);
  servers.push(p.server, m.server);
  const manifest: ModelManifest = {
    id: "fixture",
    repo: "org/model",
    revision: REV,
    dimension: 768,
    primaryBase: p.base,
    mirrorBase: m.base,
    files: Object.entries(contents).map(([path, c]) => ({
      path,
      sha256: sha(c),
      bytes: c.length,
    })),
  };
  const dir = await mkdtemp(join(tmpdir(), "gi-setup-"));
  return { manifest, dir, p, m };
}

const fromPrimary = (url: string) => contents[url.split(`/resolve/${REV}/`)[1] ?? ""];
const fromMirror = (url: string) => contents[url.slice(1).replaceAll("__", "/")];
const present = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

function request(manifest: ModelManifest, path: string): PinnedDownload {
  const file = manifest.files.find((f) => f.path === path) as ModelManifest["files"][number];
  return {
    urls: [
      `${manifest.primaryBase}/${manifest.repo}/resolve/${REV}/${path}`,
      `${manifest.mirrorBase}/${path.replaceAll("/", "__")}`,
    ],
    version: REV,
    sha256: file.sha256,
    path: `fixture/${path}`,
  };
}

describe("model setup", () => {
  it("hands each missing file to the download function, pinned, and skips an installed one", async () => {
    const { manifest, dir, p, m } = await fixture(fromPrimary, fromMirror);
    const installed = manifest.files[0] as ModelManifest["files"][number];
    await mkdir(dirname(join(dir, "fixture", installed.path)), { recursive: true });
    await writeFile(join(dir, "fixture", installed.path), contents[installed.path] as string);
    const calls: PinnedDownload[] = [];
    const result = await setupModel({
      modelsDir: dir,
      manifest,
      download: async (file) => {
        calls.push(file);
        return join(dir, file.path);
      },
    });
    assert.equal(result.dir, modelFolder(dir, manifest));
    assert.deepEqual(
      calls.map((c) => c.path),
      manifest.files.slice(1).map((f) => `fixture/${f.path}`),
    );
    for (const [i, call] of calls.entries()) {
      const file = manifest.files[i + 1] as ModelManifest["files"][number];
      assert.equal(call.version, REV);
      assert.equal(call.sha256, file.sha256);
      assert.equal(call.urls.length, 2);
      assert.ok(call.urls[0]?.startsWith(p.base));
      assert.ok(call.urls[1]?.startsWith(m.base));
    }
    assert.deepEqual([p.hits, m.hits], [[], []], "setup fetched nothing itself");
    await rm(dir, { recursive: true });
  });

  it("the default downloader checks the pinned hash", async () => {
    const { manifest, dir, p, m } = await fixture(() => "wrong bytes", fromMirror);
    await assert.rejects(
      pinnedDownload(dir)(request(manifest, "config.json")),
      (e: unknown) => e instanceof GroveIndexError && e.code === "hash_mismatch",
    );
    assert.equal(await present(join(dir, "fixture", "config.json")), false);
    assert.equal(p.hits.length, 1);
    assert.deepEqual(m.hits, [], "a mismatch does not try the mirror");
    await rm(dir, { recursive: true });
  });

  it("the default downloader falls back to the mirror when the primary host fails", async () => {
    const { manifest, dir, p, m } = await fixture(() => undefined, fromMirror);
    const landed = await pinnedDownload(dir)(request(manifest, "onnx/vision_model.onnx"));
    assert.equal(landed, join(dir, "fixture", "onnx/vision_model.onnx"));
    assert.equal(await readFile(landed, "utf8"), contents["onnx/vision_model.onnx"]);
    assert.equal(p.hits.length, 1);
    assert.equal(m.hits.length, 1);
    await rm(dir, { recursive: true });
  });

  it("the default downloader fails with download_failed when every host fails", async () => {
    const { manifest, dir } = await fixture(
      () => undefined,
      () => undefined,
    );
    const file = request(manifest, "config.json");
    await assert.rejects(pinnedDownload(dir)(file), (e: unknown) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "download_failed");
      assert.deepEqual(e.details, { path: file.path, urls: file.urls });
      return true;
    });
    await rm(dir, { recursive: true });
  });

  it("the default downloader skips a file already present with its pinned hash", async () => {
    const { manifest, dir, p, m } = await fixture(fromPrimary, fromMirror);
    const target = join(dir, "fixture", "config.json");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, contents["config.json"] as string);
    assert.equal(await pinnedDownload(dir)(request(manifest, "config.json")), target);
    assert.deepEqual([p.hits, m.hits], [[], []]);
    await rm(dir, { recursive: true });
  });

  it("setupModel without a download function installs every file through the default", async () => {
    const { manifest, dir } = await fixture(fromPrimary, fromMirror);
    await setupModel({ modelsDir: dir, manifest });
    for (const [path, c] of Object.entries(contents)) {
      assert.equal(await readFile(join(dir, "fixture", path), "utf8"), c);
    }
    await rm(dir, { recursive: true });
  });

  it("refuses darwin-x64 before any download", async () => {
    const intelMac = { platform: "darwin", arch: "x64" };
    await assert.rejects(
      setupModel({
        modelsDir: tmpdir(),
        platform: intelMac,
        download: () => Promise.reject(new Error("nothing is downloaded")),
      }),
      (e: unknown) => e instanceof GroveIndexError && e.code === "platform_unsupported",
    );
    await assert.rejects(
      loadSiglip2(tmpdir(), MODEL_MANIFEST, { platform: intelMac }),
      (e: unknown) => e instanceof GroveIndexError && e.code === "platform_unsupported",
    );
  });
});

describe("the shipped manifest", () => {
  it("declares dimension 768 and a file list", () => {
    assert.equal(MODEL_MANIFEST.dimension, 768);
    assert.ok(MODEL_MANIFEST.files.some((f) => f.path === "onnx/text_model_int8.onnx"));
    assert.ok(MODEL_MANIFEST.files.some((f) => f.path === "onnx/vision_model.onnx"));
  });

  it("pins a commit and ships a sha256 for every file", () => {
    assert.equal(isPinned(MODEL_MANIFEST), true);
  });

  it("declares each file's size in bytes and the docs state their total", async () => {
    for (const f of MODEL_MANIFEST.files) {
      assert.ok(Number.isSafeInteger(f.bytes) && f.bytes > 0, f.path);
    }
    const total = MODEL_MANIFEST.files.reduce((sum, f) => sum + f.bytes, 0).toLocaleString("en-US");
    const page = await readFile(new URL("../../docs/cli.md", import.meta.url), "utf8");
    assert.ok(page.includes(`${total} bytes`), `docs/cli.md states ${total} bytes`);
  });

  it("uses GroveIndex's own release as the mirror", () => {
    assert.equal(
      MODEL_MANIFEST.mirrorBase,
      "https://github.com/clockgrove/groveindex/releases/download/models-siglip2-base",
    );
  });

  it("refuses to set up an unpinned manifest", async () => {
    await assert.rejects(
      setupModel({
        modelsDir: tmpdir(),
        manifest: { ...MODEL_MANIFEST, revision: "" },
        download: () => Promise.reject(new Error("nothing is downloaded")),
      }),
      (e: unknown) => e instanceof GroveIndexError && e.code === "model_unpinned",
    );
  });
});

describe("offline loading", () => {
  it("fails with an error naming the piece and gidx setup, and makes no network call", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const real = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      throw new Error("network");
    }) as typeof fetch;
    try {
      const folder = modelFolder(dir);
      for (const f of MODEL_MANIFEST.files.slice(1)) {
        await mkdir(dirname(join(folder, f.path)), { recursive: true });
        await writeFile(join(folder, f.path), "x");
      }
      await assert.rejects(loadSiglip2(dir), (e: unknown) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "model_missing");
        assert.match(e.message, /siglip2/);
        assert.match(e.message, /gidx setup/);
        assert.match(e.hint ?? "", /setupModel/);
        assert.equal(e.details.piece, "siglip2");
        return true;
      });
    } finally {
      globalThis.fetch = real;
    }
    assert.equal(calls, 0);
    await rm(dir, { recursive: true });
  });
});

const [NANO_MANIFEST] = speechManifests("cohere-transcribe-2.0-nano") as [ModelManifest];
const [WHISPER_MANIFEST] = speechManifests("whisper-large-v3-turbo") as [ModelManifest];
const [PARAKEET_MANIFEST, SILERO_VAD_MANIFEST] = speechManifests("parakeet-tdt-0.6b-v3") as [
  ModelManifest,
  ModelManifest,
];

describe("audio setup", () => {
  it("uses an unrecorded Parakeet install until Nano is installed", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "gi-upgrade-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const place = async (manifest: ModelManifest) => {
      for (const f of manifest.files) {
        const path = join(modelFolder(dir, manifest), f.path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, "");
        await truncate(path, f.bytes);
      }
    };
    const parakeet = "parakeet-tdt-0.6b-v3";
    const nano = "cohere-transcribe-2.0-nano";
    await place(PARAKEET_MANIFEST);
    assert.equal((await installedAudioModels(dir)).transcriber, undefined);
    await place(SILERO_VAD_MANIFEST);
    assert.equal((await installedAudioModels(dir)).transcriber?.id, parakeet);
    const ready = await baselineReadiness(dir);
    assert.equal(ready.pieces.speech.title, speechModels[parakeet].title);
    assert.equal(ready.pieces.speech.installed, true);
    assert.equal(await chosenSpeech(dir), nano);
    assert.equal((await installedAudioModels(dir, {}, nano)).transcriber, undefined);
    await place(NANO_MANIFEST);
    assert.equal((await installedAudioModels(dir)).transcriber?.id, nano);
    await chooseSpeech(dir, parakeet);
    assert.equal((await installedAudioModels(dir)).transcriber?.id, parakeet);
  });

  it("requests exactly the CLAP and Whisper manifests' files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const paths: string[] = [];
    const result = await setupModels({
      modelsDir: dir,
      manifests: [CLAP_MANIFEST, WHISPER_MANIFEST],
      download: async (d) => {
        paths.push(d.path);
        return d.path;
      },
    });
    const expected = [CLAP_MANIFEST, WHISPER_MANIFEST].flatMap((m) =>
      m.files.map((f) => `${m.id}/${f.path}`),
    );
    assert.deepEqual(paths, expected);
    assert.equal(
      paths.some((p) => p.startsWith(`${MODEL_MANIFEST.id}/`)),
      false,
    );
    assert.deepEqual(
      result.dirs,
      [dir, dir].map((_, i) => modelFolder(dir, [CLAP_MANIFEST, WHISPER_MANIFEST][i]!)),
    );
    await rm(dir, { recursive: true, force: true });
  });

  it("opens the CLAP space and the transcriber only when each one's files are present", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const clap = { id: "clap" } as never;
    const whisper = { id: "whisper" } as never;
    const loaders = { clap: async () => clap, speech: async () => whisper };
    assert.deepEqual(await installedAudioModels(dir, loaders), {});
    const place = async (m: ModelManifest) => {
      for (const f of m.files) {
        await mkdir(dirname(join(modelFolder(dir, m), f.path)), { recursive: true });
        await writeFile(join(modelFolder(dir, m), f.path), "");
      }
    };
    await chooseSpeech(dir, "parakeet-tdt-0.6b-v3");
    await place(PARAKEET_MANIFEST);
    assert.deepEqual(await installedAudioModels(dir, loaders), {}, "its helper is missing");
    await place(SILERO_VAD_MANIFEST);
    assert.deepEqual(await installedAudioModels(dir, loaders), { transcriber: whisper });
    await place(CLAP_MANIFEST);
    assert.deepEqual(await installedAudioModels(dir, loaders), {
      spaces: [clap],
      transcriber: whisper,
    });
    await rm(dir, { recursive: true, force: true });
  });

  it("loads the chosen speech model once its files are present", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const loaded: string[] = [];
    const loaders = {
      speech: async (id: string) => {
        loaded.push(id);
        return { id } as never;
      },
    };
    await chooseSpeech(dir, "whisper-large-v3-turbo");
    assert.deepEqual(await installedAudioModels(dir, loaders), {});
    for (const f of WHISPER_MANIFEST.files) {
      await mkdir(dirname(join(modelFolder(dir, WHISPER_MANIFEST), f.path)), { recursive: true });
      await writeFile(join(modelFolder(dir, WHISPER_MANIFEST), f.path), "");
    }
    assert.deepEqual(await installedAudioModels(dir, loaders), {
      transcriber: { id: "whisper-large-v3-turbo" },
    });
    assert.deepEqual(loaded, ["whisper-large-v3-turbo"]);
    await rm(dir, { recursive: true, force: true });
  });
});

describe("setup", () => {
  const baselineFiles: Record<string, Buffer> = {};
  const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const ffmpegBinary = Buffer.from("\x7fELFfake-ffmpeg-binary");
  const browserBinary = Buffer.from("fake-browser");

  async function loopback(): Promise<string> {
    const server = createServer((req, res) => {
      const body = baselineFiles[req.url ?? ""];
      if (body === undefined) res.statusCode = 404;
      res.end(body);
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function fakeModel(id: string, base: string): ModelManifest {
    const content = Buffer.from(`${id}-weights`);
    baselineFiles[`/${id}/resolve/${"b".repeat(40)}/w.bin`] = content;
    return {
      id,
      repo: id,
      revision: "b".repeat(40),
      primaryBase: base,
      mirrorBase: base,
      files: [{ path: "w.bin", sha256: sha256(content), bytes: content.length }],
    };
  }

  async function seams(calls: string[][]) {
    const base = await loopback();
    const zip = zipSync({ ffmpeg: ffmpegBinary });
    baselineFiles["/ffmpeg.zip"] = Buffer.from(zip);
    const pins: BaselinePins = {
      models: {
        siglip2: fakeModel("siglip2", base),
        text: fakeModel("text", base),
        reranker: fakeModel("reranker", base),
        clap: fakeModel("clap", base),
        speech: [fakeModel("whisper", base)],
      },
      ffmpeg: {
        release: "9.1",
        builds: {
          "linux-x64": {
            url: `${base}/ffmpeg.zip`,
            archiveSha256: sha256(Buffer.from(zip)),
            entry: "ffmpeg",
            sha256: sha256(ffmpegBinary),
            bytes: ffmpegBinary.length,
          },
        },
      },
      browser: {
        version: "161.0.8219.4",
        builds: {
          "linux-x64": {
            executable: "shell/chrome-headless-shell",
            sha256: sha256(browserBinary),
            bytes: browserBinary.length,
          },
        },
      },
    };
    return {
      pins,
      platform: { platform: "linux", arch: "x64" },
      installBrowser: async (args: string[], env: NodeJS.ProcessEnv) => {
        calls.push(args);
        const target = join(env.PLAYWRIGHT_BROWSERS_PATH ?? "", "shell/chrome-headless-shell");
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, browserBinary);
      },
    };
  }

  it("installs the whole baseline, returns its readiness, and installs the browser whatever the choice", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    const calls: string[][] = [];
    const messages: string[] = [];
    const done = await setup(
      { models, state },
      (m) => messages.push(m),
      { channel: "chrome" },
      await seams(calls),
    );
    assert.equal(done.ready, true);
    assert.deepEqual(Object.keys(done.pieces), BASELINE_PIECES);
    assert.equal(done.pieces.reranker.title, "MiniLM cross-encoder");
    assert.deepEqual(
      await readFile(join(models, "reranker", "w.bin")),
      Buffer.from("reranker-weights"),
    );
    assert.equal(done.pieces.text.title, "Bekko text model");
    assert.deepEqual(await readFile(join(models, "text", "w.bin")), Buffer.from("text-weights"));
    assert.equal(calls.length, 1);
    assert.ok(messages.length > 0);
    assert.deepEqual(await readBrowserChoice(state), { channel: "chrome" });
    assert.deepEqual(await baselineReadiness(models, await seams([])), done);
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  it("keeps the recorded browser when none is chosen, and records nothing without one", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    await setup({ models, state }, undefined, undefined, await seams([]));
    await assert.rejects(readFile(browserChoiceFile(state), "utf8"), { code: "ENOENT" });
    await setup({ models, state }, undefined, { channel: "chrome" }, await seams([]));
    await setup({ models, state }, undefined, undefined, await seams([]));
    assert.deepEqual(await readBrowserChoice(state), { channel: "chrome" });
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  it("the MCP setup tool installs the same baseline gidx setup does, and keeps the recorded browser", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    await setup(
      { models: await mkdtemp(join(tmpdir(), "gi-setup-")), state },
      undefined,
      {
        connect: "ws://127.0.0.1:1",
      },
      await seams([]),
    );
    const fetched: string[] = [];
    const counted = async () => {
      const s = await seams([]);
      const download = pinnedDownload(models);
      return {
        ...s,
        download: (f: PinnedDownload) => {
          fetched.push(f.path);
          return download(f);
        },
      };
    };
    const ffmpeg = installedFfmpegPath(models, { platform: "linux", arch: "x64" });
    const options = await counted();
    const folder = await mkdtemp(join(tmpdir(), "gi-setup-folder-"));
    const config = { folder, models, state, embedder: "scripted" } as const;
    const session = await mcpSession(config, { backend: "shared", ...config });
    const server = createMcpServer({
      folder,
      models,
      state,
      index: async () => {
        await assertModelFiles(models, options.pins.models.siglip2);
        return session.index();
      },
      localReason: session.localReason,
      setup: mcpSetup({ models, state, ffmpeg }, options),
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    try {
      const blocked = await client.callTool({ name: "find", arguments: { words: "lantern" } });
      assert.equal(blocked.isError, true);
      assert.equal(
        JSON.parse((blocked.content as { text: string }[])[0]!.text).error.code,
        "model_missing",
      );
      const before = await client.callTool({ name: "status", arguments: {} });
      assert.equal(
        (before.structuredContent as { baseline: BaselineReadiness }).baseline.ready,
        false,
      );
      const r = await client.callTool({ name: "setup", arguments: {} });
      assert.notEqual(r.isError, true);
      const found = await client.callTool({ name: "find", arguments: { words: "lantern" } });
      assert.deepEqual((found.structuredContent as { hits: unknown[] }).hits, []);
      const viaMcp = r.structuredContent as unknown as BaselineReadiness;
      assert.equal(viaMcp.ready, true);
      const status = await serverScope(() => baselineReadiness(models, { ...options, ffmpeg }));
      assert.deepEqual(JSON.parse(JSON.stringify(status)), viaMcp);
      const missing = await serverScope(() =>
        baselineReadiness(models, { ...options, ffmpeg: join(models, "missing") }),
      );
      assert.equal(missing.ready, false);
      assert.equal(missing.pieces.ffmpeg.installed, true);
      assert.deepEqual(Object.keys(viaMcp.pieces), BASELINE_PIECES);
      for (const p of Object.values(viaMcp.pieces)) assert.equal(p.installed, true);
      assert.ok(fetched.length > 0);
      fetched.length = 0;
      const viaCli = await setup({ models, state }, undefined, undefined, await counted());
      assert.deepEqual(fetched, [], "gidx setup after the MCP tool downloads nothing");
      assert.deepEqual(JSON.parse(JSON.stringify(viaCli)), viaMcp);
      assert.deepEqual(await readBrowserChoice(state), { connect: "ws://127.0.0.1:1" });
    } finally {
      await client.close();
      await session.close();
      await rm(folder, { recursive: true, force: true });
    }
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  it("records the speech choice, installs exactly its manifests' files and reports its piece", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    const chosen = speechManifests("whisper-large-v3-turbo");
    const ids = chosen.map((m) => `${m.id}/`);
    const requested: string[] = [];
    const base = await seams([]);
    const fake = pinnedDownload(models);
    const download = async (f: PinnedDownload) => {
      if (!ids.some((id) => f.path.startsWith(id))) return fake(f);
      requested.push(f.path);
      return join(models, f.path);
    };
    const { speech: _own, ...models2 } = base.pins.models;
    const seam = { ...base, download, pins: { ...base.pins, models: models2 } };
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    await setup({ models, state, speech: "whisper-large-v3-turbo" }, say, {}, seam);
    for (const [id, model] of Object.entries(speechModels)) {
      const line = said.find((l) => l.trimStart().startsWith(id));
      assert.ok(line?.includes(`${(model.bytes / 1e9).toFixed(1)} GB, `), line);
      assert.equal(line?.includes("(chosen)"), id === "whisper-large-v3-turbo");
    }
    assert.equal(await chosenSpeech(models), "whisper-large-v3-turbo");
    assert.deepEqual(
      requested,
      chosen.flatMap((m) => m.files.map((f) => `${m.id}/${f.path}`)),
    );
    const ready = await baselineReadiness(models, { pins: { ...base.pins, models: models2 } });
    assert.equal(ready.pieces.speech.title, "Whisper large-v3 turbo");
    assert.equal(ready.pieces.speech.version, WHISPER_MANIFEST.revision);
    assert.equal(ready.pieces.speech.bytes, 2991020839);
    assert.equal(ready.pieces.speech.installed, false);
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  async function trackSpeechDownloads(models: string) {
    const speechIds = Object.keys(speechModels)
      .flatMap(speechManifests)
      .map((m) => `${m.id}/`);
    const requested: string[] = [];
    const base = await seams([]);
    const local = pinnedDownload(models);
    const download = async (f: PinnedDownload) => {
      if (!speechIds.some((id) => f.path.startsWith(id))) return local(f);
      requested.push(f.path);
      return join(models, f.path);
    };
    const { speech: _own, ...models2 } = base.pins.models;
    const seam = { ...base, download, pins: { ...base.pins, models: models2 } };
    return { requested, seam };
  }

  it("the MCP setup tool given the CLI's --speech installs the recorded choice without recording it", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    const { requested, seam } = await trackSpeechDownloads(models);
    const globals = { models, state, speech: "whisper-large-v3-turbo" };
    await mcpSetup(globals, seam)();
    await assert.rejects(readFile(join(models, "speech.json")), { code: "ENOENT" });
    assert.deepEqual(
      requested,
      NANO_MANIFEST.files.map((f) => `${NANO_MANIFEST.id}/${f.path}`),
    );
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });

  for (const choice of [undefined, "parakeet-tdt-0.6b-v3", "whisper-large-v3-turbo"] as const) {
    it(`gidx setup installs ${choice ?? "Nano by default"} without changing the choice`, async (t) => {
      const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
      t.after(() => rm(state, { recursive: true, force: true }));
      const models = join(state, "models");
      if (choice) await chooseSpeech(models, choice);
      const expected = choice ?? "cohere-transcribe-2.0-nano";
      const { requested, seam } = await trackSpeechDownloads(models);
      await setup({ models, state }, undefined, {}, seam);
      assert.equal(await chosenSpeech(models), expected);
      assert.deepEqual(
        requested,
        speechModels[expected].files.map((f) => `${f.folder}/${f.path}`),
      );
    });
  }

  it("installs the default speech model when none is recorded", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const requested: string[] = [];
    const stop = new Error("stop");
    const base = await seams([]);
    const fake = pinnedDownload(models);
    const { speech: _own, ...models2 } = base.pins.models;
    const download = async (f: PinnedDownload) => {
      if (
        f.path.startsWith("siglip2/") ||
        f.path.startsWith("text/") ||
        f.path.startsWith("reranker/") ||
        f.path.startsWith("clap/")
      )
        return fake(f);
      requested.push(f.path);
      throw stop;
    };
    await assert.rejects(
      setupBaseline({
        modelsDir: models,
        ...base,
        download,
        pins: { ...base.pins, models: models2 },
      }),
      stop,
    );
    assert.ok(requested[0]?.startsWith(`${NANO_MANIFEST.id}/`), requested[0]);
    await rm(models, { recursive: true, force: true });
  });

  it("refuses an invalid browser choice before installing anything", async () => {
    const models = await mkdtemp(join(tmpdir(), "gi-setup-"));
    const state = await mkdtemp(join(tmpdir(), "gi-setup-state-"));
    for (const choice of [
      { channel: "chrome", connect: "ws://x" },
      { channel: " " },
      { connect: "http://x" },
      { connectOverCDP: "ftp://x" },
    ]) {
      await assert.rejects(
        setup({ models, state }, undefined, choice, {
          download: async () => assert.fail("downloaded"),
          installBrowser: async () => assert.fail("installed"),
        }),
        (e: GroveIndexError) => e.code === "invalid_input",
      );
    }
    await rm(models, { recursive: true, force: true });
    await rm(state, { recursive: true, force: true });
  });
});
