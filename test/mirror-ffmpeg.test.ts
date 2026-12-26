import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { checkFfmpeg } from "../scripts/mirror-models.ts";
import { BASELINE_PINS } from "../src/baseline.ts";

const body = readFileSync(new URL("../scripts/ffmpeg-release.md", import.meta.url), "utf8");
const builds = Object.entries(BASELINE_PINS.ffmpeg.builds);
const assets = builds.flatMap(([platform, build]) => [
  { name: basename(build.url), size: 123, digest: `sha256:${build.archiveSha256}` },
  { name: `source-${platform}.tar.xz`, size: 456, digest: null },
]);
const tag = "ffmpeg-9.1";

test("weekly check reports each missing FFmpeg archive and rejects changed bytes", async () => {
  assert.deepEqual(await checkFfmpeg(false, () => ({ body, assets })), []);
  for (const [, build] of builds) {
    const name = basename(build.url);
    const remaining = assets.filter((a) => a.name !== name);
    assert.deepEqual(await checkFfmpeg(false, () => ({ body, assets: remaining })), [
      `${tag}: ${name} is missing`,
    ]);
    assert.deepEqual(
      await checkFfmpeg(false, () => ({
        body,
        assets: [...remaining, { name, size: 123, digest: null }],
      })),
      [`${tag}: ${name} differs from its pin`],
    );
  }
});

test("publication requires source and notices and rechecks the uploaded archive", async () => {
  const missing = assets.slice(1);
  const refuse = async () => assert.fail("unexpected upload");
  for (const [platform] of builds) {
    const source = `source-${platform}.tar.xz`;
    assert.ok(body.includes(source));
    assert.ok(
      (
        await checkFfmpeg(
          true,
          () => ({ body, assets: missing.filter((a) => a.name !== source) }),
          refuse,
        )
      ).includes(`${tag}: ${source} is missing or empty`),
    );
  }
  assert.ok((await checkFfmpeg(true, () => ({ body: null, assets: missing }), refuse)).length);
  let uploaded = false;
  const build = builds[0]![1];
  assert.deepEqual(
    await checkFfmpeg(
      true,
      () => ({ body, assets: uploaded ? assets : missing }),
      async (release, files) => {
        assert.equal(release, tag);
        assert.deepEqual(files, [
          {
            path: basename(build.url),
            urls: [build.url],
            sha256: build.archiveSha256,
            version: "9.1",
          },
        ]);
        uploaded = true;
      },
    ),
    [],
  );
  assert.ok(uploaded);
});
