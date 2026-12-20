// Fixtures under test/fixtures/twelvelabs are built from the Twelve Labs API reference:
//   create: https://docs.twelvelabs.io/v1.3/api-reference/create-embeddings-v2/create-async-embedding-task
//   poll:   https://docs.twelvelabs.io/v1.3/api-reference/create-embeddings-v2/retrieve-embeddings
// Everything runs offline: the SDK's global fetch is replaced by a router replaying them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, it } from "node:test";
import { pendingSource } from "../src/contract.ts";
import type { Embedder } from "../src/embedder.ts";
import { GroveIndexError } from "../src/errors.ts";
import { type HostedOptions, hostedEmbedder } from "../src/hosted/embedder.ts";
import { pendingWork, refreshTree } from "../src/indexer.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { type LoadedView, type Source, type SourceDocument, sha256Hex } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const KEY = "secret-abc";
const SENTINEL = "sentinel-must-not-be-sent";
const env = { TEST_KEY: KEY };
const SYNC = "https://api.twelvelabs.io/v1.3/embed-v2";
const TASKS = `${SYNC}/tasks`;

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/twelvelabs/${name}.json`, import.meta.url), "utf8"));
const created = fixture("task-created");
const processing = fixture("task-processing");
const readyVideo = fixture("task-ready-video");
const readyAudio = fixture("task-ready-audio");
const readyImage = fixture("task-ready-image");
const failed = fixture("task-failed");
const ID: string = created._id;

interface Call {
  method: string;
  url: string;
  headers: Headers;
  body: Record<string, unknown> | undefined;
}

describe("twelvelabs embed tasks", () => {
  const original = globalThis.fetch;
  const SDK_VARS = ["TWELVE_LABS_API_KEY", "TWELVELABS_API_KEY", "TWELVELABS_BASE_URL"];
  const saved: Record<string, string | undefined> = {};
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  let calls: Call[] = [];

  beforeEach(() => {
    for (const v of SDK_VARS) {
      saved[v] = process.env[v];
      process.env[v] = SENTINEL;
    }
    calls = [];
  });
  afterEach(async () => {
    globalThis.fetch = original;
    for (const v of SDK_VARS) {
      if (saved[v] === undefined) delete process.env[v];
      else process.env[v] = saved[v];
    }
    for (const l of locals.splice(0)) await l.close();
    await cleanup(...dirs.splice(0));
  });

  const json = (v: unknown) =>
    new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });

  /** Replays the create fixture, and `poll(n)` for the n-th GET of a task (1-based). */
  function replay(poll: (n: number) => unknown) {
    let gets = 0;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const call: Call = {
        method: init?.method ?? "GET",
        url: String(url),
        headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      if (call.method === "POST" && call.url === TASKS) return json(created);
      // A document's own (empty) text is embedded synchronously; the jobs carry the media.
      if (call.method === "POST" && call.url === SYNC) {
        return json({ data: [{ embedding: readyImage.data[0].embedding }] });
      }
      if (call.method === "GET" && call.url === `${TASKS}/${ID}`) {
        const r = poll(++gets);
        if (r instanceof Response) return r;
        return json(r);
      }
      return new Response("unexpected", { status: 500 });
    }) as typeof fetch;
  }
  const mediaOf = (c: Call, kind: string) =>
    (
      c.body as Record<
        string,
        { media_source: { base64_string: string }; embedding_scope: string[] }
      >
    )[kind] as { media_source: { base64_string: string }; embedding_scope: string[] };
  const posts = () => calls.filter((c) => c.method === "POST" && c.url === TASKS);
  const gets = () => calls.filter((c) => c.method === "GET");

  const embedder = (model: "marengo3.0" | "marengo3.5", timeoutMs = 60_000) =>
    hostedEmbedder({
      route: "twelvelabs",
      vendor: "twelvelabs",
      model,
      key: { keyEnv: "TEST_KEY" },
      env,
      jobs: { pollIntervalMs: 0, timeoutMs },
    } as HostedOptions);

  const bytes = (s: string) => new TextEncoder().encode(s);
  const box = (type: string, ...body: Uint8Array[]) => {
    const size = 8 + body.reduce((n, b) => n + b.length, 0);
    const out = new Uint8Array(size);
    const v = new DataView(out.buffer);
    v.setUint32(0, size);
    out.set(bytes(type), 4);
    let at = 8;
    for (const b of body) {
      out.set(b, at);
      at += b.length;
    }
    return out;
  };
  /** An MP4 whose movie header declares `seconds` at a timescale of 1000. */
  function mp4(seconds: number): Uint8Array {
    const body = new Uint8Array(100);
    const v = new DataView(body.buffer);
    v.setUint32(12, 1000);
    v.setUint32(16, seconds * 1000);
    return new Uint8Array([
      ...box("ftyp", bytes("isom\0\0\0\0")),
      ...box("moov", box("mvhd", body)),
    ]);
  }
  /** A WAV header declaring `seconds` of 8-bit mono audio at 1 kHz. */
  function wav(seconds: number): Uint8Array {
    const b = new Uint8Array(44);
    const v = new DataView(b.buffer);
    b.set(bytes("RIFF"), 0);
    b.set(bytes("WAVE"), 8);
    b.set(bytes("fmt "), 12);
    v.setUint32(16, 16, true);
    v.setUint16(20, 1, true);
    v.setUint16(22, 1, true);
    v.setUint32(24, 1000, true);
    v.setUint32(28, 1000, true);
    v.setUint16(32, 1, true);
    v.setUint16(34, 8, true);
    b.set(bytes("data"), 36);
    v.setUint32(40, seconds * 1000, true);
    return b;
  }

  function sourceOf(docs: Record<string, LoadedView[]>): Source {
    return {
      async list(): Promise<SourceDocument[]> {
        return Object.keys(docs).map((id) => ({
          id,
          uri: `doc://${id}`,
          path: `${id}.bin`,
          version: "1",
        }));
      },
      async load(item) {
        return { bytes: bytes(item.id), views: docs[item.id] as LoadedView[] };
      },
    };
  }
  const run = (store: MemoryStore, e: Embedder, source: Source) =>
    refreshTree({ store, embedders: [e], source, fields: {}, tree: "t" });
  const ledger = async (store: MemoryStore, e: Embedder, media: Uint8Array, view: string) =>
    store.jobs(`${e.id}@${e.revision}`, [{ sha256: sha256Hex(media), view }]);
  const timedRows = async (store: MemoryStore) =>
    (await store.query({ limit: 100 }))
      .map((h) => h.row)
      .filter((r) => r.view.includes("#s"))
      .sort((a, b) => a.key.localeCompare(b.key));
  const norm = (v: Float32Array) => Math.hypot(...v);
  const spans = (segments: { start_sec: number; end_sec: number }[]) =>
    segments.map((s) => [s.start_sec, s.end_sec]);
  const anchors = (rows: { anchor?: unknown }[]) =>
    rows.map((r) => {
      const a = r.anchor as { startS: number; endS: number };
      return [a.startS, a.endS];
    });

  it("submits a video, polls while it processes, and records timed views from the result", async () => {
    replay((n) => (n <= 2 ? processing : readyVideo));
    const media = mp4(14.5);
    const e = embedder("marengo3.0");
    const store = new MemoryStore();
    const stats = await run(
      store,
      e,
      sourceOf({
        a: [{ view: "clip", kind: "video", video: media, anchor: { startS: 10, endS: 24.5 } }],
      }),
    );
    assert.equal(stats.embeddedVideo, 1);

    assert.equal(posts().length, 1);
    const post = posts()[0]!;
    assert.equal(post.url, TASKS);
    assert.equal(post.headers.get("x-api-key"), KEY);
    assert.ok(!JSON.stringify([...post.headers]).includes(SENTINEL));
    assert.equal(post.body?.input_type, "video");
    assert.equal(post.body?.model_name, "marengo3.0");
    assert.equal(
      mediaOf(post, "video").media_source.base64_string,
      Buffer.from(media).toString("base64"),
    );
    assert.deepEqual(mediaOf(post, "video").embedding_scope, ["clip"]);
    assert.equal(gets().length, 3);
    for (const g of gets()) assert.equal(g.headers.get("x-api-key"), KEY);

    const rows = await timedRows(store);
    assert.deepEqual(
      anchors(rows),
      spans(readyVideo.data).map(([s, t]) => [10 + s!, 10 + t!]),
    );
    assert.ok(rows.every((r) => r.viewKind === "video"));
    for (const r of rows) {
      const vectors = Object.values(r.vectors) as Float32Array[];
      assert.equal(vectors.length, 1);
      assert.equal(vectors[0]!.length, 512);
      assert.ok(Math.abs(norm(vectors[0]!) - 1) < 1e-5);
    }
  });

  it("records an unanchored audio job at the spans the vendor returns", async () => {
    replay((n) => (n === 1 ? processing : readyAudio));
    const media = wav(12);
    const store = new MemoryStore();
    const stats = await run(
      store,
      embedder("marengo3.0"),
      sourceOf({ a: [{ view: "voice", kind: "audio", audio: media }] }),
    );
    assert.equal(stats.embeddedAudio, 1);
    const post = posts()[0]!;
    assert.equal(post.body?.input_type, "audio");
    assert.equal(
      mediaOf(post, "audio").media_source.base64_string,
      Buffer.from(media).toString("base64"),
    );
    assert.deepEqual(mediaOf(post, "audio").embedding_scope, ["clip"]);
    const rows = await timedRows(store);
    assert.deepEqual(anchors(rows), spans(readyAudio.data));
    assert.ok(rows.every((r) => r.viewKind === "audio"));
    assert.ok(
      rows.every((r) =>
        Object.values(r.vectors).every((v) => Math.abs(norm(v as Float32Array) - 1) < 1e-5),
      ),
    );
  });

  it("embeds an image on marengo3.5 as one asset vector on the image row", async () => {
    replay(() => readyImage);
    const media = bytes("an image");
    const store = new MemoryStore();
    const e = embedder("marengo3.5");
    const stats = await run(store, e, sourceOf({ a: [{ view: "", image: media }] }));
    assert.equal(stats.embeddedImages, 1);
    const post = posts()[0]!;
    assert.equal(post.body?.input_type, "image");
    assert.equal(post.body?.model_name, "marengo3.5");
    assert.equal(
      mediaOf(post, "image").media_source.base64_string,
      Buffer.from(media).toString("base64"),
    );
    assert.deepEqual(mediaOf(post, "image").embedding_scope, ["asset"]);
    assert.equal(posts().length, 1);
    assert.equal((await timedRows(store)).length, 0);
    const own = (await store.query({ limit: 100 })).map((h) => h.row).find((r) => r.view === "");
    const vector = Object.values(own?.vectors ?? {})[0] as Float32Array;
    assert.equal(vector.length, 512);
    assert.ok(Math.abs(norm(vector) - 1) < 1e-5);
  });

  it("resumes a job a stopped sync left running, without submitting the media again", async () => {
    const media = mp4(14.5);
    const source = sourceOf({ a: [{ view: "clip", kind: "video", video: media }] });
    const store = new MemoryStore();
    replay(() => processing);
    const first = embedder("marengo3.0", 0);
    await assert.rejects(
      run(store, first, source),
      (e) => e instanceof GroveIndexError && e.code === "remote_failed",
    );
    assert.equal(posts().length, 1);
    assert.deepEqual(
      (await ledger(store, first, media, "#video")).map((j) => j.job),
      [ID],
    );
    assert.equal((await timedRows(store)).length, 0);

    calls = [];
    replay(() => readyVideo);
    await run(store, embedder("marengo3.0", 0), source);
    assert.equal(posts().length, 0, "nothing is submitted again");
    assert.deepEqual(
      gets().map((g) => g.url),
      [`${TASKS}/${ID}`],
    );
    assert.equal((await timedRows(store)).length, readyVideo.data.length);
  });

  it("resumes after a poll request failed", async () => {
    const media = wav(12);
    const source = sourceOf({ a: [{ view: "voice", kind: "audio", audio: media }] });
    const store = new MemoryStore();
    // A rejected fetch would leave the SDK's 60 s request timer running (twelvelabs-js
    // core/fetcher/makeRequest.js:34-39 clears it only after a response) and hold the test
    // process open, so the poll fails with a response the SDK does not retry.
    replay(() => new Response("bad gateway", { status: 400 }));
    const first = embedder("marengo3.0");
    await assert.rejects(run(store, first, source));
    assert.equal(posts().length, 1);
    assert.deepEqual(
      (await ledger(store, first, media, "#audio")).map((j) => j.job),
      [ID],
    );

    calls = [];
    replay(() => readyAudio);
    await run(store, embedder("marengo3.0"), source);
    assert.equal(posts().length, 0);
    assert.equal((await timedRows(store)).length, readyAudio.data.length);
  });

  it("reports a failed job with the vendor's message, forgets it, and submits again next time", async () => {
    const media = mp4(14.5);
    const source = sourceOf({ a: [{ view: "clip", kind: "video", video: media }] });
    const store = new MemoryStore();
    const e = embedder("marengo3.0");
    replay(() => failed);
    await assert.rejects(run(store, e, source), (err) => {
      assert.ok(err instanceof GroveIndexError);
      assert.equal(err.code, "remote_failed");
      assert.ok(err.message.includes(failed.error.message));
      assert.ok(!(err.message + JSON.stringify(err.details)).includes(KEY));
      return true;
    });
    assert.deepEqual(await ledger(store, e, media, "#video"), []);
    assert.equal(posts().length, 1);
    await assert.rejects(run(store, embedder("marengo3.0"), source));
    assert.equal(posts().length, 2);
    assert.equal((await timedRows(store)).length, 0);
  });

  describe("pending()", () => {
    async function open() {
      const dir = await tempDir("twelvelabs-pending");
      dirs.push(dir);
      const index = await LocalIndex.open({
        dir,
        collection: "c",
        embedder: embedder("marengo3.0"),
        fields: {},
      });
      locals.push(index);
      return index;
    }

    it("counts media seconds from the headers before any request", async () => {
      replay(() => processing);
      const work = await pendingWork({
        store: new MemoryStore(),
        embedders: [embedder("marengo3.0")],
        source: sourceOf({
          v: [{ view: "v", kind: "video", video: mp4(14.5) }],
          a: [{ view: "a", kind: "audio", audio: wav(7) }],
        }),
        fields: {},
        tree: "t",
        measure: () => ({}),
      });
      assert.equal(calls.length, 0);
      assert.equal(work.spaces[0]?.measured?.videoSeconds, 14.5);
      assert.equal(work.spaces[0]?.measured?.audioSeconds, 7);
    });

    // KNOWN GAP: LocalIndex.pending() receives views through the contract, which sends no media
    // bytes for pending (src/contract.ts:500-502 syncView(v, false); src/local.ts:288-290 loads
    // empty bytes), so a view without an anchor has no seconds to count and the price is unknown
    // for that reason too, not only because none is published.
    it("counts an unanchored view's header seconds through pending()", {
      todo: "pending() never sees the media bytes, so header seconds are lost",
    }, async () => {
      replay(() => processing);
      const index = await open();
      const r = await pendingSource(
        index,
        sourceOf({
          v: [{ view: "v", kind: "video", video: mp4(14.5) }],
          a: [{ view: "a", kind: "audio", audio: wav(7) }],
        }),
      );
      assert.equal(calls.length, 0);
      assert.equal(r.spaces[0]?.units?.videoSeconds, 14.5);
      assert.equal(r.spaces[0]?.units?.audioSeconds, 7);
    });

    it("takes an anchored view's seconds from its anchor", async () => {
      replay(() => processing);
      const index = await open();
      const r = await pendingSource(
        index,
        sourceOf({
          v: [{ view: "v", kind: "video", video: mp4(99), anchor: { startS: 2, endS: 12 } }],
        }),
      );
      assert.equal(calls.length, 0);
      assert.equal(r.spaces[0]?.units?.videoSeconds, 10);
      assert.equal(r.spaces[0]?.price, "unknown");
    });
  });
});
