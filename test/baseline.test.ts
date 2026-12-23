import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import {
  BASELINE_PINS,
  type BaselinePins,
  baselineReadiness,
  installedFfmpegPath,
  setupBaseline,
} from "../src/baseline.ts";
import { GroveIndexError } from "../src/errors.ts";
import type { ModelManifest } from "../src/model-manifest.ts";

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
const PLATFORM = { platform: "linux", arch: "x64" };

const files: Record<string, Buffer> = {};
const servers: Server[] = [];
const hits: string[] = [];
after(() => servers.forEach((s) => s.close()));

async function start(): Promise<string> {
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const body = files[req.url ?? ""];
    if (body === undefined) {
      res.statusCode = 404;
      res.end();
    } else res.end(body);
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function model(id: string, base: string): ModelManifest {
  const content = Buffer.from(`${id}-weights`);
  files[`/${id}/resolve/${"b".repeat(40)}/w.bin`] = content;
  return {
    id,
    repo: id,
    revision: "b".repeat(40),
    primaryBase: base,
    mirrorBase: base,
    files: [{ path: "w.bin", sha256: sha(content), bytes: content.length }],
  };
}

const ffmpegBinary = Buffer.from("fake-ffmpeg-binary");
const browserBinary = Buffer.from("fake-browser");

async function pins(base: string, browserPinned = true): Promise<BaselinePins> {
  const gz = gzipSync(ffmpegBinary);
  files["/ffmpeg-linux-x64.gz"] = gz;
  return {
    models: {
      siglip2: model("siglip2", base),
      text: model("text", base),
      reranker: model("reranker", base),
      clap: model("clap", base),
      speech: [model("whisper", base)],
    },
    ffmpeg: {
      release: "b6.1.1",
      base,
      builds: {
        "linux-x64": {
          gzSha256: sha(gz),
          gzBytes: gz.length,
          sha256: sha(ffmpegBinary),
          bytes: ffmpegBinary.length,
        },
      },
    },
    browser: {
      version: "161.0.8219.4",
      builds: {
        "linux-x64": {
          executable: "shell/chrome-headless-shell",
          sha256: browserPinned ? sha(browserBinary) : "",
          bytes: browserPinned ? browserBinary.length : 0,
        },
      },
    },
  };
}

function installer(calls: string[][]) {
  return async (args: string[], env: NodeJS.ProcessEnv) => {
    calls.push(args);
    const target = join(env.PLAYWRIGHT_BROWSERS_PATH ?? "", "shell/chrome-headless-shell");
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, browserBinary);
  };
}

const tmp = () => mkdtemp(join(tmpdir(), "baseline-"));

describe("baseline", () => {
  it("installs every piece, then a second run downloads nothing", async () => {
    const base = await start();
    const p = await pins(base);
    const dir = await tmp();
    const calls: string[][] = [];
    const run = () =>
      setupBaseline({
        modelsDir: dir,
        platform: PLATFORM,
        pins: p,
        installBrowser: installer(calls),
      });
    const first = await run();
    assert.equal(first.ready, true);
    for (const piece of Object.values(first.pieces)) {
      assert.equal(piece.installed, true);
      assert.ok(piece.version.length > 0);
      assert.ok(piece.bytes > 0);
    }
    assert.equal(first.pieces.ffmpeg.bytes, ffmpegBinary.length);
    assert.equal(calls.length, 1);
    hits.length = 0;
    const second = await run();
    assert.equal(second.ready, true);
    assert.deepEqual(hits, []);
    assert.equal(calls.length, 1);
  });

  it("uses a named FFmpeg in place of the pinned one", async () => {
    const base = await start();
    const p = await pins(base);
    const dir = await tmp();
    const { ready, pieces } = await setupBaseline({
      modelsDir: dir,
      platform: PLATFORM,
      pins: p,
      ffmpeg: process.execPath,
      installBrowser: installer([]),
    });
    assert.equal(ready, true);
    assert.equal(pieces.ffmpeg.path, process.execPath);
    assert.ok(!hits.includes("/ffmpeg-linux-x64.gz"));
  });

  it("re-downloads a corrupted file", async () => {
    const base = await start();
    const p = await pins(base);
    const dir = await tmp();
    const options = { modelsDir: dir, platform: PLATFORM, pins: p, installBrowser: installer([]) };
    await setupBaseline(options);
    await writeFile(installedFfmpegPath(dir, PLATFORM, p), "bad");
    hits.length = 0;
    await setupBaseline(options);
    assert.deepEqual(hits, ["/ffmpeg-linux-x64.gz"]);
  });

  it("throws hash_mismatch for a gz that does not match its pin", async () => {
    const base = await start();
    const p = await pins(base);
    files["/ffmpeg-linux-x64.gz"] = gzipSync("something else");
    await assert.rejects(
      setupBaseline({
        modelsDir: await tmp(),
        platform: PLATFORM,
        pins: p,
        installBrowser: installer([]),
      }),
      (e) => e instanceof GroveIndexError && e.code === "hash_mismatch",
    );
  });

  it("throws model_unpinned naming the browser when its hash is not pinned", async () => {
    const base = await start();
    const p = await pins(base, false);
    await assert.rejects(
      setupBaseline({
        modelsDir: await tmp(),
        platform: PLATFORM,
        pins: p,
        installBrowser: installer([]),
      }),
      (e) =>
        e instanceof GroveIndexError && e.code === "model_unpinned" && /browser/.test(e.message),
    );
  });

  it("reports every piece missing on an empty folder", async () => {
    const r = await baselineReadiness(await tmp(), { platform: PLATFORM });
    assert.equal(r.ready, false);
    assert.equal(r.pieces.reranker.bytes, 23856961);
    assert.equal(r.pieces.reranker.version, "a09144355adeed5f58c8ed011d209bf8ee5a1fec");
    assert.equal(r.pieces.text.bytes, 23685047);
    assert.equal(r.pieces.text.version, "751bff37182d3f1213fa05d7196b954e230abad9");
    assert.deepEqual(
      Object.values(r.pieces).map((x) => x.installed),
      Array(7).fill(false),
    );
    assert.ok(installedFfmpegPath("/m", PLATFORM).endsWith(join("ffmpeg", "b6.1.1", "ffmpeg")));
  });

  it("pins every supported platform's FFmpeg and browser by sha256 and size", async () => {
    for (const key of ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"]) {
      const ff = BASELINE_PINS.ffmpeg.builds[key];
      const br = BASELINE_PINS.browser.builds[key];
      assert.match(ff?.sha256 ?? "", /^[0-9a-f]{64}$/, `ffmpeg ${key}`);
      assert.match(br?.sha256 ?? "", /^[0-9a-f]{64}$/, `browser ${key}`);
      assert.ok((br?.bytes ?? 0) > 0 && (br?.diskBytes ?? 0) > (br?.bytes ?? 0), key);
    }
    const r = await baselineReadiness(await tmp(), { platform: PLATFORM });
    assert.equal(r.pieces.browser.bytes, BASELINE_PINS.browser.builds["linux-x64"]?.diskBytes);
  });

  it("refuses darwin-x64", async () => {
    await assert.rejects(
      setupBaseline({ modelsDir: await tmp(), platform: { platform: "darwin", arch: "x64" } }),
      (e) => e instanceof GroveIndexError && e.code === "platform_unsupported",
    );
  });
});
