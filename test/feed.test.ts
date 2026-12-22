import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Index, type IndexDescription, type IndexHit, syncSource } from "../src/contract.ts";
import { FEED_FIELDS, feedSource, plainText } from "../src/feed.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { AudioInput, Transcriber, Transcript } from "@clockgrove/groveconvert/media";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { videoStandIn } from "./helpers/video.ts";
import { spokenWav } from "./helpers/wav.ts";

const OTTER = spokenWav("welcome to river notes\nthe otter crossed the river");
const SECRET = spokenWav("secret words never heard");
const PLAIN = spokenWav("a kettle whistles");
const ATOM_AUDIO = spokenWav("the heron waits patiently");

const FILM = "not really video";
const WALRUS = spokenWav("a walrus sings loudly from the ice shelf");
// The episode at /r.wav: the publisher replaces it at the same URL during a test.
let replaced = OTTER;
let replacedTag = '"r1"';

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
  readonly paid = false;
  readonly leavesMachine = false;
  heard: string[] = [];
  private readonly inner = new ScriptedTranscriber();
  async transcribe(audio: AudioInput): Promise<Transcript> {
    const transcript = await this.inner.transcribe(audio);
    this.heard.push(transcript.segments.map((s) => s.text).join(" "));
    return transcript;
  }
}

// The scripted transcriber hears one line each 5 s: the otter is said in the second.
const OTTER_MOMENT = { startS: 5, endS: 10 };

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
        case "/r.xml":
          return send(200, "application/rss+xml", feedRXml());
        case "/r.wav":
          return req.headers["if-none-match"] === replacedTag
            ? send(304, "audio/wav", "", { etag: replacedTag })
            : send(200, "audio/wav", replaced, { etag: replacedTag });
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

  const feedRXml = () => `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Replaced</title>
<item><title>Same URL</title><guid>r1</guid><enclosure url="${base}/r.wav" length="${replaced.length}" type="audio/wav"/></item>
</channel></rss>`;

  const feedBXml = () => `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom"><title>Wetlands</title><id>b</id><updated>2024-01-01T00:00:00Z</updated>
<entry><title>Herons</title><id>urn:b1</id><updated>2024-02-01T00:00:00Z</updated><link rel="alternate" href="${base}/ep/b1"/>
<link rel="enclosure" href="${base}/b.wav" type="audio/wav" length="${ATOM_AUDIO.length}"/><summary>about herons</summary></entry></feed>`;

  async function open(t: Transcriber, at?: string) {
    const dir = at ?? (await tempDir("feed-index"));
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber: t,
      fields: FEED_FIELDS,
      ...(at === undefined && { store: new MemoryStore(FEED_FIELDS) }),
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
      assert.deepEqual(hit.anchor, OTTER_MOMENT);
    });

    it("keeps the title, plain show notes, uri and fields", async () => {
      const { hits } = await local.find({
        words: "otters water",
        limit: 5,
        include: ["documentText"],
      });
      const hit = hits.find((h) => h.id === idOf("g1")) as IndexHit;
      assert.equal(hit.uri, `${base}/ep/1`);
      assert.equal(hit.text, undefined);
      assert.equal(
        (hit.documentText ?? "").startsWith("Otters & rivers\n\nNotes on otters & water."),
        true,
      );
      assert.ok(!(hit.documentText ?? "").includes("evil"));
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

  it("revalidates an enclosure the index asks for, and takes the publisher's new audio at the same URL", async () => {
    const dir = await tempDir("feed-replaced-cache");
    dirs.push(dir);
    const local = await open(new Recording());
    const source = () =>
      feedSource({ feeds: [`${base}/r.xml`], cacheDir: dir, env: { PATH: noPath } });
    await syncSource(local, source());
    assert.equal((await local.find({ words: "otter", limit: 3 })).hits[0]?.id, `${base}/r.xml#r1`);
    replaced = WALRUS;
    replacedTag = '"r2"';
    requests.length = 0;
    const r = await syncSource(local, source());
    assert.ok(r.written > 0);
    assert.ok(requests.some((q) => q.path === "/r.wav" && q.status === 200));
    const walrus = await local.find({ words: "walrus", limit: 3 });
    assert.equal(walrus.hits[0]?.id, `${base}/r.xml#r1`);
    assert.equal(walrus.hits[0]?.media, "transcript");
  });

  it("hears an episode again from its cached copy when the speech model changes", async () => {
    const dir = await tempDir("feed-heard");
    const source = () =>
      feedSource({ feeds: [feedA, `${base}/r.xml`], cacheDir, env: { PATH: noPath } });
    await syncSource(await open(new Recording(), dir), source());
    locals.pop()?.close();

    const other = Object.assign(new Recording(), { id: "another-transcriber" });
    const local = await open(other, dir);
    requests.length = 0;
    const again = await syncSource(local, source());
    // The kettle and both otters; neither the publisher's transcript nor the film is heard.
    assert.equal(again.written, 3);
    assert.equal(other.heard.length, 3);
    assert.ok(!other.heard.some((h) => h.includes("secret")));
    const sent = requests.filter((q) => q.path === "/r.wav");
    assert.deepEqual(
      sent.map((q) => q.status),
      [304],
      "asked whether it changed, and sent nothing",
    );
    requests.length = 0;
    assert.equal((await syncSource(local, source())).written, 0);
    assert.ok(!requests.some((q) => q.path.endsWith(".wav")));
  });

  it("sends nothing to a remote index or one with a hosted space", async () => {
    const local: IndexDescription = {
      backend: "local",
      collection: "c",
      embedder: { id: "e", revision: "1", dimension: 4, paid: false },
      spaces: [],
      media: [],
      fields: {},
    };
    const hostedSpace = {
      id: "h",
      revision: "1",
      dimension: 4,
      paid: true,
      inputs: [],
      hosted: {},
    } as unknown as IndexDescription["spaces"][number];
    for (const d of [
      { ...local, backend: "server" },
      { ...local, spaces: [hostedSpace] },
    ]) {
      requests.length = 0;
      const index = { describe: async () => d } as unknown as Index;
      await assert.rejects(syncSource(index, sourceA()), {
        code: "invalid_input",
        message: /belong to their publishers/,
      });
      assert.deepEqual(requests, []);
    }
  });

  it("reads show notes as HTML and keeps a < that opens no tag", () => {
    assert.equal(plainText("if a < b then c > d"), "if a < b then c > d");
    assert.equal(plainText("x &lt; y &amp;&amp; z &gt; w"), "x < y && z > w");
    assert.equal(
      plainText("<p>One <b>two</b></p><script>evil()</script><style>p{}</style>three<br>four"),
      "One two\nthree\nfour",
    );
  });

  it("needs feeds or an OPML file", () => {
    assert.throws(
      () => feedSource({ cacheDir }),
      (e: { code?: string }) => e.code === "invalid_input",
    );
  });
});
