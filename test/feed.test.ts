import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type IndexHit, syncSource } from "../src/contract.ts";
import { FEED_FIELDS, feedSource } from "../src/feed.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { Transcriber, TranscriptSegment } from "../src/transcriber.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { videoStandIn } from "./helpers/video.ts";
import { spokenWav } from "./helpers/wav.ts";

const OTTER = spokenWav("the otter crossed the river");
const SECRET = spokenWav("secret words never heard");
const PLAIN = spokenWav("a kettle whistles");
const ATOM_AUDIO = spokenWav("the heron waits patiently");

const FILM = "not really video";

const VTT = `WEBVTT

NOTE ignored

00:00:01.000 --> 00:00:04.000
<v Host>welcome back to the show</v>

00:00:05.000 --> 00:00:09.000
<c>lighthouse</c> <i>keeper</i>
`;

class Recording implements Transcriber {
  readonly id = "recording-transcriber";
  readonly revision = "1";
  heard: string[] = [];
  private readonly inner = new ScriptedTranscriber();
  async transcribe(audio: Uint8Array): Promise<TranscriptSegment[]> {
    const segments = await this.inner.transcribe(audio);
    this.heard.push(segments.map((s) => s.text).join(" "));
    return segments;
  }
}

interface Hit {
  path: string;
  method: string;
  status: number;
}

describe("a podcast feed source", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const requests: Hit[] = [];
  let server: http.Server;
  let base: string;
  let feedA: string;
  let feedB: string;
  let opmlPath: string;
  let noPath: string;
  let cacheDir: string;

  before(async () => {
    server = http.createServer((req, res) => {
      const path = req.url ?? "";
      const send = (status: number, type: string, body: string | Uint8Array, extra = {}) => {
        requests.push({ path, method: req.method ?? "", status });
        res.writeHead(status, { "content-type": type, ...extra });
        res.end(body);
      };
      const feed = (body: string, etag: string) =>
        req.headers["if-none-match"] === etag
          ? send(304, "application/rss+xml", "", { etag })
          : send(200, "application/rss+xml", body, {
              etag,
              "last-modified": "Mon, 01 Jan 2024 10:00:00 GMT",
            });
      switch (path) {
        case "/a.xml":
          return feed(feedAXml(), '"a1"');
        case "/b.xml":
          return send(200, "application/atom+xml", feedBXml());
        case "/1.wav":
          return send(200, "audio/wav", OTTER);
        case "/2.wav":
          return send(200, "audio/wav", SECRET);
        case "/4.wav":
          return send(200, "audio/wav", PLAIN);
        case "/b.wav":
          return send(200, "audio/wav", ATOM_AUDIO);
        case "/3.mp4":
          return send(200, "video/mp4", FILM);
        case "/2.vtt":
          return send(200, "text/vtt", VTT);
        case "/4.txt":
          return send(200, "text/plain", "the beekeeper hums softly\n");
        default:
          return send(404, "text/plain", "no");
      }
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    feedA = `${base}/a.xml`;
    feedB = `${base}/b.xml`;
    const dir = await tempDir("feed-opml");
    dirs.push(dir);
    opmlPath = join(dir, "feeds.opml");
    await writeFile(
      opmlPath,
      `<?xml version="1.0"?><opml version="2.0"><head/><body><outline text="all"><outline type="rss" text="A" xmlUrl="${feedA}"/><outline type="rss" text="B" xmlUrl="${feedB}"/></outline></body></opml>`,
    );
    noPath = join(dir, "no-ffmpeg");
    await mkdir(noPath);
    cacheDir = join(dir, "cache");
    await mkdir(cacheDir);
  });

  after(async () => {
    for (const l of locals) l.close();
    server.close();
    await cleanup(...dirs);
  });

  const feedAXml = () => `<?xml version="1.0"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
<channel><title>River Notes</title><link>${base}</link><description>d</description>
<item><title>Otters &amp; rivers</title><link>${base}/ep/1</link><guid isPermaLink="false">g1</guid><pubDate>Mon, 01 Jan 2024 10:00:00 GMT</pubDate>
<description>short</description><content:encoded><![CDATA[<p>Notes on <b>otters</b> &amp; water.</p><script>evil()</script>]]></content:encoded>
<enclosure url="${base}/1.wav" length="${OTTER.length}" type="audio/wav"/><itunes:duration>01:02</itunes:duration></item>
<item><title>The keeper</title><guid>g2</guid><enclosure url="${base}/2.wav" length="${SECRET.length}" type="audio/wav"/>
<podcast:transcript url="${base}/2.vtt" type="text/vtt" language="en"/></item>
<item><title>A film</title><guid>g3</guid><description>moving pictures of weather</description><enclosure url="${base}/3.mp4" length="16" type="video/mp4"/></item>
<item><title>Bees</title><guid>g4</guid><enclosure url="${base}/4.wav" length="${PLAIN.length}" type="audio/wav"/>
<podcast:transcript url="${base}/4.txt" type="text/plain"/></item>
<item><title>No enclosure</title><guid>g5</guid><description>skipped</description></item>
</channel></rss>`;

  const feedBXml = () => `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Wetlands</title><id>b</id><updated>2024-01-01T00:00:00Z</updated>
<entry><title>Herons</title><id>urn:b1</id><updated>2024-02-01T00:00:00Z</updated><link rel="alternate" href="${base}/ep/b1"/>
<link rel="enclosure" href="${base}/b.wav" type="audio/wav" length="${ATOM_AUDIO.length}"/><summary>about herons</summary></entry></feed>`;

  async function open(t: Transcriber) {
    const dir = await tempDir("feed-index");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber: t,
      fields: FEED_FIELDS,
      store: new MemoryStore(FEED_FIELDS),
    });
    locals.push(local);
    return local;
  }

  // An empty PATH: no FFmpeg is found, whatever the machine has.
  const sourceA = () => feedSource({ feeds: [feedA], cacheDir, env: { PATH: noPath } });

  describe("one feed", () => {
    let local: LocalIndex;
    const t = new Recording();
    before(async () => {
      local = await open(t);
      await syncSource(local, sourceA());
    });

    const idOf = (g: string) => `${feedA}#${g}`;

    it("finds an episode by words spoken in it, with the moment", async () => {
      const { hits } = await local.find({ words: "otter", limit: 5 });
      const hit = hits[0] as IndexHit;
      assert.equal(hit.id, idOf("g1"));
      assert.equal(hit.media, "transcript");
      const a = hit.anchor as { startS: number; endS: number };
      assert.ok(a.startS >= 0 && a.endS > a.startS);
    });

    it("keeps the title, plain show notes, uri and fields", async () => {
      const { hits } = await local.find({ words: "otters water", limit: 5 });
      const hit = hits.find((h) => h.id === idOf("g1")) as IndexHit;
      assert.equal(hit.uri, `${base}/ep/1`);
      assert.equal(
        (hit.text ?? "").startsWith("Otters & rivers\n\nNotes on otters & water."),
        true,
      );
      assert.ok(!(hit.text ?? "").includes("evil"));
      assert.deepEqual(hit.fields, {
        feed: "River Notes",
        published: "2024-01-01T10:00:00.000Z",
        duration: 62,
        enclosureType: "audio/wav",
        media: "audio",
      });
    });

    it("takes a timed transcript as the episode's views and never transcribes its audio", async () => {
      const { hits } = await local.find({ words: "lighthouse keeper", limit: 5 });
      const hit = hits[0] as IndexHit;
      assert.equal(hit.id, idOf("g2"));
      assert.equal(hit.media, "transcript");
      assert.deepEqual(hit.anchor, { startS: 5, endS: 9 });
      assert.equal(hit.uri, `${base}/2.wav`);
      assert.ok(!t.heard.some((h) => h.includes("secret")));
      assert.ok(t.heard.some((h) => h.includes("otter")));
    });

    it("indexes a video episode by its text and fields without requesting it, with no FFmpeg", async () => {
      const { hits } = await local.find({ words: "moving pictures of weather", limit: 5 });
      const hit = hits.find((h) => h.id === idOf("g3")) as IndexHit;
      assert.ok(hit);
      assert.equal(hit.fields?.media, "video");
      assert.ok(!requests.some((r) => r.path === "/3.mp4"));
    });

    it("joins an untimed transcript to the text and still transcribes the audio", async () => {
      const { hits } = await local.find({ words: "beekeeper hums", limit: 5 });
      assert.ok(hits.some((h) => h.id === idOf("g4")));
      assert.ok(t.heard.some((h) => h.includes("kettle")));
    });

    it("writes nothing and downloads nothing on a second run, the feed answering 304", async () => {
      requests.length = 0;
      const r = await syncSource(local, sourceA());
      assert.equal(r.written, 0);
      assert.deepEqual(
        requests.map((q) => [q.path, q.status]),
        [["/a.xml", 304]],
      );
    });

    it("keeps enclosures in the content-addressed cache", async () => {
      assert.ok((await readdir(join(cacheDir, "sha256"))).length >= 5);
    });
  });

  it("indexes both feeds of an OPML file", async () => {
    const local = await open(new Recording());
    const dir = await tempDir("feed-opml-cache");
    dirs.push(dir);
    await syncSource(local, feedSource({ opml: opmlPath, cacheDir: dir, env: { PATH: noPath } }));
    const otter = await local.find({ words: "otter", limit: 3 });
    assert.equal(otter.hits[0]?.id, `${feedA}#g1`);
    const heron = await local.find({ words: "heron waits", limit: 3 });
    assert.equal(heron.hits[0]?.id, `${feedB}#urn:b1`);
    assert.equal(heron.hits[0]?.uri, `${base}/ep/b1`);
  });

  it("takes the video path for a video episode when FFmpeg is found", async () => {
    // The stand-in FFmpeg knows a video by file name: the cache keeps it under its SHA-256.
    const name = createHash("sha256").update(FILM).digest("hex");
    const stand = await videoStandIn({
      [name]: {
        video: true,
        durationS: 20,
        frames: [
          { t: 0, caption: "red lantern on a porch" },
          { t: 4.5, caption: "blue rowing boat on a calm lake" },
        ],
        speech: "the harbour bell rings twice",
        leadS: 12,
      },
    });
    const dir = await tempDir("feed-video-cache");
    dirs.push(dir, stand.dir);
    const local = await open(new Recording());
    requests.length = 0;
    await syncSource(
      local,
      feedSource({ feeds: [feedA], cacheDir: dir, ffmpeg: stand.ffmpeg, env: { PATH: noPath } }),
    );
    assert.ok(requests.some((r) => r.path === "/3.mp4" && r.status === 200));
    const boat = await local.find({ words: "rowing boat", limit: 3 });
    assert.equal(boat.hits[0]?.id, `${feedA}#g3`);
    assert.deepEqual(boat.hits[0]?.anchor, { startS: 4.5, endS: 20 });
    const bell = await local.find({ words: "harbour bell", limit: 3 });
    assert.equal(bell.hits[0]?.id, `${feedA}#g3`);
    const a = bell.hits[0]?.anchor as { startS: number; endS: number };
    assert.ok(a.startS >= 10 && a.endS > a.startS);
  });

  it("needs feeds or an OPML file", () => {
    assert.throws(
      () => feedSource({ cacheDir }),
      (e: { code?: string }) => e.code === "invalid_input",
    );
  });
});
