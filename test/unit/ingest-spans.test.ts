import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { encodeWav } from "@clockgrove/groveconvert/media";
import { folderSource } from "../../src/folder.ts";
import { checkVideoOptions, mediaDocument } from "../../src/media.ts";
import { ingestSpans } from "../../src/ingest-spans.ts";
import { sha256Hex, viewBytes } from "../../src/source.ts";
import { pdf } from "../helpers/documents.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { videoStandIn } from "../helpers/video.ts";

const versions = { format: "1", embedder: "media@2" };

test("audio spans share one decoded window and preserve the final partial window", async () => {
  const doc = await mediaDocument(
    "audio",
    { bytes: encodeWav({ samples: new Float32Array(71 * 8000), sampleRate: 8000 }) },
    checkVideoOptions({}),
  );
  const spans = ingestSpans(doc, versions);
  assert.deepEqual(
    spans.map((s) => s.span),
    [
      { kind: "time", startS: 0, endS: 60 },
      { kind: "time", startS: 50, endS: 71 },
    ],
  );
  assert.deepEqual(
    spans.map((s) => s.views.map((v) => v.view)),
    [
      ["w0", "w1", "w2", "w3", "w4", "w5"],
      ["w5", "w6", "w7"],
    ],
  );
  assert.equal(spans[0]?.views[5], doc.views[5]);
  assert.equal(spans[1]?.views[0], doc.views[5]);
  assert.equal(ingestSpans({ ...doc, views: doc.views.slice(0, 6) }, versions).length, 1);
});

test("video windows include scenes crossing a boundary with their original frame bytes", async (t) => {
  const root = await tempDir("video-spans");
  t.after(() => cleanup(root));
  const stand = await videoStandIn({
    "clip.mp4": {
      video: true,
      durationS: 110,
      frames: [
        { t: 0, caption: "first" },
        { t: 45, caption: "shared" },
        { t: 75, caption: "last" },
      ],
    },
  });
  t.after(() => cleanup(stand.dir));
  await writeFile(join(root, "clip.mp4"), "container bytes");
  const source = folderSource(root, { ffmpeg: stand.ffmpeg });
  const [entry] = await source.list();
  assert.ok(entry);
  const doc = await source.load(entry);
  const spans = ingestSpans(doc, versions);
  assert.deepEqual(
    spans.map((s) => s.span),
    [
      { kind: "time", startS: 0, endS: 60 },
      { kind: "time", startS: 50, endS: 110 },
    ],
  );
  assert.deepEqual(
    await Promise.all(
      spans.map((s) =>
        Promise.all(s.views.map(async (v) => new TextDecoder().decode(await viewBytes(v)))),
      ),
    ),
    [
      ["first", "shared"],
      ["shared", "last"],
    ],
  );
});

test("converted PDF outputs are keyed by source bytes and page range with both versions", async (t) => {
  const root = await tempDir("page-spans");
  t.after(() => cleanup(root));
  const bytes = pdf([
    "Amber autumn breezes",
    "Winter sunlight",
    "Cherry red boats",
    "Warm nights",
    "Green leaves",
    "Shining glass",
    "Quiet harvest",
    "Yellow birch",
    "Distant cabin",
    "Singing hum",
    "Long shadows",
  ]);
  await writeFile(join(root, "reading.pdf"), bytes);
  const source = folderSource(root);
  const [entry] = await source.list();
  assert.ok(entry);
  const doc = await source.load(entry);
  const spans = ingestSpans(doc, versions);
  const sha256 = sha256Hex(bytes);
  const pages = [
    { kind: "pages", first: 1, last: 10 },
    { kind: "pages", first: 11, last: 11 },
  ];
  assert.deepEqual(
    spans.map(({ views, ...rest }) => rest),
    pages.map((span) => ({
      sha256,
      span,
      ...versions,
      key: JSON.stringify([sha256, span]),
    })),
  );
  const first = Array.from({ length: 10 }, (_, i) => i + 1);
  assert.deepEqual(
    spans.map((s) =>
      s.views.map((v) => [v.view, v.anchor && "page" in v.anchor ? v.anchor.page : undefined]),
    ),
    [first, [11]].map((range) => [
      ...range.map((page) => [`m${page - 1}`, page]),
      ...range.map((page) => [`i${page - 1}`, page]),
    ]),
  );
  const byName = (a: { view: string }, b: { view: string }) => a.view.localeCompare(b.view);
  assert.deepEqual(spans.flatMap((s) => s.views).sort(byName), [...doc.views].sort(byName));
});

test("sparse anchors leave no empty intermediate spans and reject excessive expansion", () => {
  const doc = {
    bytes: new Uint8Array(),
    views: [
      { view: "late", anchor: { startS: 1_000_000, endS: 1_000_000 } },
      { view: "intro", text: "Intro" },
    ],
  };
  assert.deepEqual(
    ingestSpans(doc, versions).map((s) => s.span),
    [{ kind: "time", startS: 999950, endS: 1000000 }, { kind: "whole" }],
  );
  for (const anchor of [
    { page: 0 },
    { startS: 5, endS: 4 },
    { startS: 0, endS: 1e10 },
    { startS: 0, endS: Infinity },
  ]) {
    assert.throws(() => ingestSpans({ ...doc, views: [{ view: "bad", anchor }] }, versions), {
      code: "invalid_input",
    });
  }
});
