import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { checkFfmpeg as check } from "../scripts/mirror-models.ts";
import { BASELINE_PINS } from "../src/baseline.ts";

const body = readFileSync(new URL("../scripts/ffmpeg-release.md", import.meta.url), "utf8");
const builds = Object.entries(BASELINE_PINS.ffmpeg.builds);
const sources = new Map(
  builds.map(([platform, build]) => [
    build.archiveSha256,
    {
      url: `https://example.org/${platform}.tar.xz`,
      sha256: build.sha256,
    },
  ]),
);
function checkFfmpeg(
  publish: boolean,
  read: Parameters<typeof check>[1],
  write?: Parameters<typeof check>[2],
) {
  return check(publish, read, write, sources);
}
const assets = builds.flatMap(([platform, build]) => [
  { name: basename(build.url), size: 123, digest: `sha256:${build.archiveSha256}` },
  { name: `source-${platform}.tar.xz`, size: 456, digest: `sha256:${build.sha256}` },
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
          () => ({
            body,
            assets: missing.map((a) => (a.name === source ? { ...a, digest: null } : a)),
          }),
          refuse,
        )
      ).includes(`${tag}: ${source} is empty or differs from its pin`),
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

test("manual publication creates the release and verifies all sources before any binary", async () => {
  let release: { body: string; assets: typeof assets } | undefined;
  const batches: string[][] = [];
  const problems = await check(
    true,
    () => release,
    async (name, files) => {
      assert.equal(name, tag);
      assert.ok(release);
      batches.push(files.map((file) => file.path));
      for (const file of files) {
        const asset = assets.find((a) => a.name === file.path)!;
        assert.equal(asset.digest, `sha256:${file.sha256}`);
        release.assets.push(asset);
      }
    },
    sources,
    (name, notes) => {
      assert.equal(name, tag);
      assert.equal(notes, body.trim());
      release = { body: notes, assets: [] };
    },
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(batches, [
    builds.map(([platform]) => `source-${platform}.tar.xz`),
    builds.map(([, build]) => basename(build.url)),
  ]);
});

test("a missing source after upload or an unreviewed source blocks binary publication", async () => {
  const source = assets[1]!.name;
  const partial = () => ({ body, assets: assets.slice(2) });
  let writes = 0;
  assert.deepEqual(
    await checkFfmpeg(true, partial, async (_, files) => {
      writes++;
      assert.deepEqual(
        files.map((file) => file.path),
        [source],
      );
    }),
    [`${tag}: ${source} is missing`, `${tag}: ${assets[0]!.name} is missing`],
  );
  assert.equal(writes, 1);
  const problems = await check(
    true,
    () => ({ body, assets: assets.slice(1) }),
    async () => assert.fail("unexpected upload"),
    new Map(),
  );
  assert.ok(problems.includes(`${tag}: no reviewed corresponding source for ${assets[0]!.name}`));
});
