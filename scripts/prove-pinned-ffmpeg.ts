/**
 * Proves that this platform's pinned FFmpeg installs, and that a folder's video and audio read with
 * it: `node scripts/prove-pinned-ffmpeg.ts`. It downloads the build. The release suite runs it on
 * every platform. Pass --fallback on Linux x64 to verify all secondary archives and decode in server scope.
 * An optional directory after --fallback supplies the publisher archives as <platform>-<arch>.zip.
 */
import assert from "node:assert/strict";
import { openAsBlob } from "node:fs";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BASELINE_PINS, installedFfmpegPath, setupFfmpeg } from "../src/baseline.ts";
import { pinnedDownload } from "../src/download.ts";
import { serverScope } from "../src/sandbox.ts";
import { sha256File } from "../src/setup.ts";
import { folderSource } from "../src/folder.ts";

const clip = join(import.meta.dirname, "../test/fixtures/hosted/cloudflare-recorded/clip.mp4");
// Half a second of tone.
const mp3 =
  "SUQzBAAAAAAAIlRTU0UAAAAOAAADTGF2ZjYyLjMuMTAwAAAAAAAAAAAAAAD/8yjEAA0gaow/TxgACxbaAAr1er1er1ezv36sTiGKhrLeJuJuOMhBoGghisZHlATB8Hwf4Y4P//fynn+U8/0e/oV0mHf/+if/8yjEBg3ospABm3gAMh+C/jJgQ6bAkBYgNkOQqEHJhYD2HKTkJKl9APCq7ErldB////evbWhfBUJA1+JToNL///uRpwpuQAX/8yjECQ6IcjQB3hAAAAMAsDAwQQAjBABvMM4i01khwDkbJSMZMaoxDAyzCqFPCoRZgcAEl8WxOtTTIo7/9FX///1Su8u0v6H/8yjECQv4bjAA57aBUCAwJmAxcYWN5lm3GTV5QaoI8xgjAumOghw1mZWagpGRFadFZ69S///84w47eqoiAFGBxCYcJBkVOmr/8yjEFBDwcigA5/iAzuGHcpcxj+AUIYHeBpmeT6bClBkMpGMQCJABk78ReWUh9//p/+7pX//939X//9eq///7sGNVZEjkRBH/8yjECw8QcigA57iAGhuEHAzqAzjAaNg8Lg84gSjFFBvMppkwt5gqniAMpPNFgqbqWDX/0f7v0///////+ur///3TP6zpIYv/8yjECQuobjQA57aBcgkFGBBCYbKxmCVmULkyauwxpgrgfGECZtN4Y8bAoxTWcWLWe1X///wp4EeZfQyAwYFDBI1MSHgzTez/8yjEFQyIbjAA57aAyXvTTUXIBMJoJo1ROOXtzMCsMREg20i8spwc//eq///9TcEQC01PMSEAUdmiBh2qSaBBl5xQg7mGoCj/8yjEHQtQbjQA37iBGNjAYdn4IMIwBmFwRN1K46r///1Su0zlIUuEAAOYJDRiQmmc4kZcF3Rsci1GDgBaBSA1zbMZQQEVJ0v/8yjEKgwYajQA57aAjRm0Mb/9FbEjfleJIAAIQEQABYYCYNJggCqGMzvUZug5hg2hBmhm5wjoZSJCx2nA88gn7BH///3HHjj/8yjENAuAbjQAB7YtCbZGgHDZkgQaiTnnRxpDr3HNQGoYe4N5kk6mOrQYJOANBawDxxybqBl3/3//6v///c07LOkhi7pgIEb/8yjEQQ0AbjAA37iAHCplqEcJ7mZnVmbcAophDgMEBeaf6GJJRiACnU7sapep///8K8NtfTkRUEgADAbBBMEcGkw3RMTEikX/8yjESAuAbjQA37aATB5DTC4AACAsCAVzAQALMBQApFBglDTz4d0AIBoIEIEEIAD//iKCO/ty+NgofMRISA/M0VgAJHkF5YX/8yjEVQzwdkABXhgAw00fCxcPCfCBWMmgApGAeGAsA/w1YKaJzGX/8jiIEwYk//+UzInDAxJ///WkaKBdv+kIAMmEP/wGGwT/8yjEXBfZaomVm6AAgGZDKgWl3DUSJU5oBAKyIBRY6pI6aRIkSQUaFDcRfgvhX5DcRfQVwU7I7EX4K6F+Q3pvxXcqTEFNRTP/8yjENwxQXpBZxggBLjEwMSAoYmV0YSAzKaqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo=";
async function installFallbacks(dir: string, archives?: string) {
  assert.equal(process.platform, "linux");
  assert.equal(process.arch, "x64");
  for (const platform of [
    { platform: "linux", arch: "arm64" },
    { platform: "win32", arch: "x64" },
    { platform: "linux", arch: "x64" },
  ]) {
    const key = platform.platform + "-" + platform.arch;
    const primary = BASELINE_PINS.ffmpeg.builds[key]!;
    const fallback = primary.fallback;
    assert.ok(fallback);
    const download = pinnedDownload(dir, {
      fetch: async (url, init) => {
        if (String(url) === primary.url) return new Response(null, { status: 404 });
        assert.equal(String(url), fallback.url);
        return archives
          ? new Response(await openAsBlob(join(archives, key + ".zip")))
          : fetch(url, init);
      },
    });
    await setupFfmpeg(dir, BASELINE_PINS, download, platform);
    const target = installedFfmpegPath(dir, platform);
    assert.equal(await sha256File(target), fallback.sha256);
    console.log(key, fallback.entry, fallback.sha256);
  }
}

const dir = await mkdtemp(join(tmpdir(), "prove-ffmpeg-"));
try {
  const fallback = process.argv[2] === "--fallback";
  if (fallback) await installFallbacks(dir, process.argv[3]);
  else await setupFfmpeg(dir, BASELINE_PINS, pinnedDownload(dir), undefined);
  const media = join(dir, "media");
  await mkdir(media);
  await cp(clip, join(media, "clip.mp4"));
  await writeFile(join(media, "tone.mp3"), Buffer.from(mp3, "base64"));
  const decode = async () => {
    const source = folderSource(media, { ffmpeg: installedFfmpegPath(dir), modelsDir: dir });
    const docs = await source.list();
    assert.equal(docs.length, 2);
    for (const doc of docs) {
      const { views } = await source.load(doc);
      const frames = views.filter((v) => v.kind === "image").length;
      const sounds = views.filter((v) => v.kind === "audio").length;
      console.log(`${doc.id}: ${frames} frames, ${sounds} windows of sound`);
      assert.ok(doc.id === "clip.mp4" ? frames > 0 : sounds > 0);
    }
  };
  await (fallback ? serverScope(decode) : decode());
} finally {
  await rm(dir, { recursive: true, force: true });
}
