import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Index } from "../../src/contract/index-interface.ts";
import type { IndexStatus } from "../../src/contract/status.ts";
import { createMcpServer, type McpContext } from "../../src/mcp.ts";
import type { PublicHit } from "../../src/public/provider.ts";
import { speechModel } from "../../src/speech.ts";
import { closeIndex, openSurfaceIndex, publicSurface } from "../../src/surface.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";
import { gidx } from "../helpers/gidx.ts";
import { startPublicServer } from "../helpers/public-server.ts";
import { videoStandIn } from "../helpers/video.ts";

const words = "the harbour bell rings twice";
const captions = ["red lantern on a porch", "blue rowing boat on a calm lake"];

async function picture(t: TestContext) {
  const server = await startPublicServer([
    { path: "/pic", contentType: "image/png", body: "green grass" },
  ]);
  t.after(() => server.close());
  const hit: PublicHit = {
    provider: "openverse",
    id: "grass",
    media: "image",
    title: "grass",
    url: server.base + "/pic",
    landing: server.base,
    licence: "cc0",
    attribution: "",
    rank: 1,
    score: 1,
    signals: [],
  };
  return hit;
}

async function setup(t: TestContext) {
  const folder = await tempDir("public-folder");
  const stand = await videoStandIn({
    "clip.mp4": {
      video: true,
      durationS: 4,
      speech: words,
      frames: captions.map((caption, i) => ({ t: i * 2, caption })),
    },
  });
  cleanupLast(t, folder, stand.dir);
  await writeFile(join(folder, "clip.mp4"), "container bytes");
  const hit = await picture(t);
  const options = {
    folder,
    embedder: "scripted" as const,
    state: stand.dir,
    models: stand.dir,
    ffmpeg: stand.ffmpeg,
  };
  return { options, hit, stand };
}

async function checkVideo(index: Index) {
  for (const [i, caption] of captions.entries()) {
    const [frame] = (await index.find({ words: caption })).hits;
    assert.equal(frame?.id, "clip.mp4");
    assert.equal(frame.media, "image");
    assert.deepEqual(frame.anchor, { startS: i * 2, endS: i * 2 + 2 });
  }
  const [speech] = (await index.find({ words })).hits;
  assert.equal(speech?.id, "clip.mp4");
  assert.equal(speech.media, "transcript");
}

async function mcp(t: TestContext, ctx: McpContext) {
  // The video fixture runs under Node, outside the Linux server sandbox.
  const server = createMcpServer(ctx, { sandbox: false });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  t.after(() => client.close());
  return async (name: string) => {
    const result = await client.callTool({ name, arguments: {} });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  };
}

test("save-public keeps two-second video frames", async (t) => {
  const { options, stand, hit } = await setup(t);
  const file = join(stand.dir, "hit.json");
  await writeFile(file, JSON.stringify(hit));
  const args = [
    "--folder",
    options.folder,
    "--state",
    options.state,
    "--models",
    options.models,
    "--embedder",
    "scripted",
    "--ffmpeg",
    options.ffmpeg,
    "--frame-every",
    "2",
    "--json",
  ];
  const indexed = await gidx(["index", ...args]);
  assert.equal(indexed.code, 0, indexed.stderr);
  assert.ok(
    (await stand.log()).some((call) =>
      call.some((arg) => arg.includes("gte(t-prev_selected_t,2)")),
    ),
  );
  const before = await openSurfaceIndex(options);
  try {
    await checkVideo(before);
  } finally {
    await closeIndex(before);
  }
  const saved = await gidx(["save-public", file, ...args]);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).indexed.written, 1);
  const after = await openSurfaceIndex(options);
  t.after(() => closeIndex(after));
  await checkVideo(after);
});

test("a shared save keeps the frames and words indexed with a custom ffmpeg", async (t) => {
  const { options, hit } = await setup(t);
  const index = await openSurfaceIndex(options);
  t.after(() => closeIndex(index));
  const shared = async () => index;
  const call = await mcp(t, { ...options, index: shared });
  await call("index");
  await checkVideo(index);
  const previous = process.env.GROVEINDEX_FFMPEG;
  process.env.GROVEINDEX_FFMPEG = join(options.models, "missing");
  t.after(() => {
    if (previous === undefined) delete process.env.GROVEINDEX_FFMPEG;
    else process.env.GROVEINDEX_FFMPEG = previous;
  });
  const saved = await publicSurface(options, shared).save(hit);
  assert.equal(saved.indexed.written, 1);
  await checkVideo(index);
  assert.equal(
    (await index.find({ words: "green grass" })).hits[0]?.id,
    "public/openverse/grass.png",
  );
});

test("MCP status reports the selected speech model", async (t) => {
  const folder = await tempDir("speech-status");
  const options = {
    folder,
    state: folder,
    models: folder,
    embedder: "scripted" as const,
    speech: "whisper-large-v3-turbo",
  };
  const index = await openSurfaceIndex(options);
  t.after(async () => {
    await closeIndex(index);
    await cleanup(folder);
  });
  const call = await mcp(t, { ...options, index: async () => index });
  const status = (await call("status")) as unknown as IndexStatus;
  assert.equal(status.baseline?.pieces.speech.title, speechModel(options.speech).title);
});

test("save-public keeps the text indexed with the article converter", async (t) => {
  const folder = await tempDir("public-article");
  const state = await tempDir("article-state");
  t.after(() => cleanup(folder, state));
  const file = join(state, "hit.json");
  await writeFile(file, JSON.stringify(await picture(t)));
  await writeFile(
    join(folder, "page.html"),
    `<html><body><nav>Navigation</nav><article><h1>Harbour</h1><p>${"The tide turns at noon. ".repeat(30)}</p></article><footer>Copyright</footer></body></html>`,
  );
  const args = [
    "--folder",
    folder,
    "--state",
    state,
    "--embedder",
    "scripted",
    "--convert-with",
    "article",
    "--json",
  ];
  const text = async () => {
    const index = await openSurfaceIndex({ folder, state, embedder: "scripted" });
    try {
      return (await index.get({ id: "page.html", text: {} }))?.text?.content;
    } finally {
      await closeIndex(index);
    }
  };
  const indexed = await gidx(["index", ...args]);
  assert.equal(indexed.code, 0, indexed.stderr);
  const before = await text();
  assert.ok(before);
  assert.match(before, /The tide turns at noon/);
  assert.doesNotMatch(before, /Navigation|Copyright/);
  const saved = await gidx(["save-public", file, ...args]);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(JSON.parse(saved.stdout).indexed.written, 1);
  assert.equal(await text(), before);
  const status = await gidx(["status", ...args]);
  assert.equal(status.code, 0, status.stderr);
});
