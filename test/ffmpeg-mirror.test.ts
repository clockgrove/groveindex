import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { it } from "node:test";
import { zipSync } from "fflate";
import { BASELINE_PINS, installedFfmpegPath, setupFfmpeg } from "../src/baseline.ts";
import { pinnedDownload } from "../src/download.ts";

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

for (const key of ["linux-x64", "linux-arm64", "darwin-arm64", "win32-x64"]) {
  it(`setup falls back to the pinned release archive for ${key}`, async (t) => {
    const [platform, arch] = key.split("-") as [string, string];
    const target = { platform, arch };
    const build = BASELINE_PINS.ffmpeg.builds[key]!;
    const mirror = `https://github.com/clockgrove/groveindex/releases/download/ffmpeg-9.1/${basename(build.url)}`;
    const dir = await mkdtemp(join(tmpdir(), "ffmpeg-mirror-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const binary = Buffer.from("test executable");
    const archive = zipSync({ [build.entry]: binary });
    const hits: string[] = [];
    let corrupt = true;
    const server = createServer((req, res) => {
      hits.push(req.url!);
      if (req.url?.startsWith("/primary")) res.writeHead(404).end();
      else res.end(corrupt ? Buffer.from("wrong archive") : archive);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      server.close();
    });
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const download = pinnedDownload(dir, {
      fetch: async (url) => fetch(base + (url === build.url ? "/primary" : "/mirror")),
    });
    // Exercise the shipped addresses and digest before substituting a small local zip.
    await assert.rejects(
      setupFfmpeg(
        dir,
        BASELINE_PINS,
        async (file) => {
          assert.deepEqual(file.urls, [build.url, mirror]);
          assert.equal(file.sha256, build.archiveSha256);
          return download(file);
        },
        target,
      ),
      { code: "hash_mismatch" },
    );
    corrupt = false;
    const local = {
      ...build,
      url: base + "/primary.zip",
      archiveSha256: sha(archive),
      sha256: sha(binary),
    };
    const pins = {
      ...BASELINE_PINS,
      ffmpeg: { ...BASELINE_PINS.ffmpeg, mirrorBase: base + "/release", builds: { [key]: local } },
    };
    await setupFfmpeg(dir, pins, pinnedDownload(dir), target);
    assert.deepEqual(hits, ["/primary", "/mirror", "/primary.zip", "/release/primary.zip"]);
    assert.deepEqual(await readFile(installedFfmpegPath(dir, target)), binary);
  });
}
