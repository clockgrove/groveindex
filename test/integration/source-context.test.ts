import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { it, type TestContext } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { FEED_FIELDS, feedSource } from "../../src/feed.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { ScriptedCapture } from "../../src/web/scripted-capture.ts";
import { webSource } from "../../src/web/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";
import { serveWeb } from "../helpers/web.ts";

const passageModel = { window: 100, count: (s: string) => s.length, prefix: "" };

async function open(t: TestContext, fields = {}) {
  const dir = await tempDir("source-context");
  const inputs: string[] = [];
  class Recorder extends ScriptedEmbedder {
    readonly passageModel = passageModel;
    override async embedTexts(texts: string[]) {
      inputs.push(...texts);
      return super.embedTexts(texts);
    }
  }
  const index = await LocalIndex.open({
    dir,
    fields,
    embedder: new Recorder(),
    transcriber: new ScriptedTranscriber(),
  });
  t.after(async () => {
    await index.close();
    await cleanup(dir);
  });
  return { dir, index, inputs };
}

it("captured page passages use the page title and heading", async (t) => {
  const { dir } = await open(t);
  const web = await serveWeb({
    "/a": {
      html: `<html><head><title>Compass</title></head><body><article><h2>macOS</h2><p>${"Install the tools. ".repeat(30)}</p></article></body></html>`,
    },
  });
  t.after(() => web.close());
  const source = webSource({
    urls: [web.url("/a")],
    stateDir: dir,
    capture: () => new ScriptedCapture(),
    viewport: { width: 32, height: 24 },
  });
  const [doc] = await source.list();
  assert.ok(doc);
  const { views } = await source.load(doc, passageModel);
  assert.equal(views.find((v) => v.text?.includes("Install"))?.context, "Compass › macOS");
});

it("episode titles contextualize publisher and generated transcript passages", async (t) => {
  const { dir, index, inputs } = await open(t, FEED_FIELDS);
  const audio = spokenWav("leaping otter");
  const server = createServer((req, res) => {
    if (req.url === "/audio.wav")
      return res.writeHead(200, { "content-type": "audio/wav" }).end(audio);
    if (req.url === "/sub.vtt")
      return res
        .writeHead(200, { "content-type": "text/vtt" })
        .end("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nred fox\n");
    res
      .writeHead(200, { "content-type": "application/rss+xml" })
      .end(`<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Nature</title><description>Animals</description><link>${base}</link>
 <item><title>River</title><guid>1</guid><enclosure url="${base}/audio.wav" length="${audio.length}" type="audio/wav"/></item>
 <item><title>Forest</title><guid>2</guid><enclosure url="${base}/audio.wav" length="${audio.length}" type="audio/wav"/><podcast:transcript url="${base}/sub.vtt" type="text/vtt"/></item>
 </channel></rss>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await syncSource(index, feedSource({ feeds: [base + "/rss"], cacheDir: dir }));
  assert.ok(inputs.includes("River\nleaping otter"), JSON.stringify(inputs));
  assert.ok(inputs.includes("Forest\nred fox"), JSON.stringify(inputs));
});

it("pushed Markdown indexes each section only through its anchored views", async (t) => {
  const { index, inputs } = await open(t);
  await index.put({
    id: "Guide",
    markdown: `# Install\n${"other words ".repeat(20)}\n\n## macOS\ncompassneedle`,
  });
  assert.equal(inputs.filter((s) => s.includes("compassneedle")).length, 1);
  const { hits } = await index.find({ words: "compassneedle" });
  assert.deepEqual(hits[0]?.anchor, { section: ["Install", "macOS"] });
});
