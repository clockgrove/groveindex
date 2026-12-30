import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Embedder, EmbedderInput, JobEmbeddingStatus } from "../../src/embedder.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { pendingWork, refreshTree } from "../../src/indexer.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LanceStore } from "../../src/lance-store.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import type { LoadedView, Source, SourceDocument } from "../../src/source.ts";

const bytes = (s: string) => new TextEncoder().encode(s);
const vec = (...x: number[]) => Float32Array.from(x);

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

interface Script {
  submitted: { kind: EmbedderInput; media: string }[];
  polled: string[];
  /** What poll answers for a job id; the default is ready with two segments. */
  answer: (job: string, n: number) => JobEmbeddingStatus;
  onPoll?: (job: string) => Promise<void>;
}

function jobEmbedder(timeoutMs: number, script: Script): Embedder {
  return {
    id: "jobs",
    revision: "1",
    dimension: 2,
    inputs: ["text", "video", "audio"],
    embedTexts: async (t) => t.map(() => vec(1, 0)),
    jobs: {
      inputs: ["video", "audio"],
      pollIntervalMs: 0,
      timeoutMs,
      submit: async (kind, media) => {
        script.submitted.push({ kind, media: new TextDecoder().decode(media) });
        return `job${script.submitted.length}`;
      },
      poll: async (job) => {
        script.polled.push(job);
        await script.onPoll?.(job);
        // Counted across embedders, as a vendor counts a job across syncs.
        const n = script.polled.filter((j) => j === job).length;
        return script.answer(job, n);
      },
    },
  };
}

const ready = (): JobEmbeddingStatus => ({
  status: "ready",
  segments: [
    { startS: 0, endS: 2, vector: vec(0, 1) },
    { startS: 2, endS: 4, vector: vec(1, 1) },
  ],
});

const newScript = (answer: Script["answer"] = ready): Script => ({
  submitted: [],
  polled: [],
  answer,
});

function sourceOf(docs: Record<string, LoadedView[]>): Source {
  return {
    async list(): Promise<SourceDocument[]> {
      return Object.keys(docs).map((id) => ({
        id,
        uri: `doc://${id}`,
        path: `${id}.bin`,
        version: "1",
        text: id,
      }));
    },
    async load(item) {
      return { bytes: bytes(item.id), views: docs[item.id] as LoadedView[] };
    },
  };
}

const clip = (media: string, anchor = { startS: 10, endS: 14 }): LoadedView => ({
  view: "clip",
  kind: "video",
  video: bytes(media),
  anchor,
});

const run = (store: MemoryStore, embedder: Embedder, source: Source) =>
  refreshTree({ store, embedders: [embedder], source, fields: {}, tree: "t" });

const rowsOf = async (store: MemoryStore) =>
  (await store.query({ limit: 100 })).map((h) => h.row).filter((r) => r.view.includes("#s"));

describe("embedder jobs", () => {
  it("records each segment as a timed view offset by the anchor", async () => {
    const store = new MemoryStore();
    const script = newScript();
    const stats = await run(store, jobEmbedder(1000, script), sourceOf({ a: [clip("film")] }));
    assert.equal(stats.embeddedVideo, 1);
    const rows = (await rowsOf(store)).sort((x, y) => x.key.localeCompare(y.key));
    assert.equal(rows.length, 2);
    assert.equal(new Set(rows.map((r) => r.key)).size, 2);
    assert.deepEqual(
      rows.map((r) => r.anchor),
      [
        { startS: 10, endS: 12 },
        { startS: 12, endS: 14 },
      ],
    );
    assert.ok(rows.every((r) => r.viewKind === "video"));
    assert.deepEqual(Object.keys(rows[0]?.vectors ?? {}), ["jobs"]);
    assert.deepEqual([...(rows[1]!.vectors!.jobs as Float32Array)], [1, 1]);
  });

  it("records the job id before the first poll", async () => {
    const store = new MemoryStore();
    const script = newScript();
    const ledger: string[][] = [];
    script.onPoll = async () => {
      const found = await store.jobs("/t/jobs@1", [
        { sha256: await hashOf("film"), view: "#video" },
      ]);
      ledger.push(found.map((j) => j.job));
    };
    await run(store, jobEmbedder(1000, script), sourceOf({ a: [clip("film")] }));
    assert.deepEqual(ledger[0], ["job1"]);
  });

  it("resumes a job from its recorded id without submitting again", async () => {
    const store = new MemoryStore();
    const script = newScript((_, n) => (n < 2 ? { status: "processing" } : ready()));
    const source = sourceOf({ a: [clip("film")] });
    await assert.rejects(
      run(store, jobEmbedder(0, script), source),
      (e) => e instanceof GroveIndexError && e.code === "remote_failed",
    );
    assert.equal(script.submitted.length, 1);
    assert.equal((await store.query({ limit: 100 })).length, 0);
    await run(store, jobEmbedder(0, script), source);
    assert.equal(script.submitted.length, 1, "nothing is submitted again");
    assert.deepEqual(script.polled, ["job1", "job1"]);
    assert.equal((await rowsOf(store)).length, 2);
  });

  it("counts nothing for a job a stopped sync left running, since only its id is polled", async () => {
    const store = new MemoryStore();
    const script = newScript((_, n) => (n < 2 ? { status: "processing" } : ready()));
    const source = sourceOf({ a: [clip("film")] });
    const o = { store, source, fields: {}, tree: "t", measure: () => ({}) };
    await assert.rejects(run(store, jobEmbedder(0, script), source));
    const left = await pendingWork({ ...o, embedders: [jobEmbedder(0, script)], rebuild: true });
    assert.equal(left.video, 0);
    assert.equal(left.spaces[0]?.measured?.videoS ?? 0, 0);
    await run(store, jobEmbedder(0, script), source);
    assert.equal(script.submitted.length, 1);
  });

  it("records an audio and a video job of one batch on a new Lance store, each submitted once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "jobs-lance-"));
    try {
      const script = newScript();
      const embedder = jobEmbedder(1000, script);
      const source = sourceOf({
        a: [clip("film"), { view: "voice", kind: "audio", audio: wav(7) }],
      });
      for (let i = 0; i < 2; i++) {
        const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
        try {
          await refreshTree({
            store,
            embedders: [embedder],
            source,
            fields: {},
            tree: "t",
          });
        } finally {
          store.close();
        }
      }
      assert.deepEqual(script.submitted.map((s) => s.kind).sort(), ["audio", "video"]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("fails with the reason, forgets the job, and submits again next time", async () => {
    const store = new MemoryStore();
    const script = newScript(() => ({ status: "failed", reason: "unreadable media" }));
    const source = sourceOf({ a: [clip("film")] });
    await assert.rejects(
      run(store, jobEmbedder(1000, script), source),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "remote_failed" &&
        e.message.includes("unreadable media"),
    );
    assert.deepEqual(
      await store.jobs("/t/jobs@1", [{ sha256: await hashOf("film"), view: "#video" }]),
      [],
    );
    await assert.rejects(run(store, jobEmbedder(1000, script), source));
    assert.equal(script.submitted.length, 2);
  });

  it("does not submit identical content of a second document again", async () => {
    const store = new MemoryStore();
    const script = newScript();
    const embedder = jobEmbedder(1000, script);
    await run(store, embedder, sourceOf({ a: [clip("film")] }));
    await run(
      store,
      embedder,
      sourceOf({ a: [clip("film")], b: [clip("film", { startS: 0, endS: 4 })] }),
    );
    assert.equal(script.submitted.length, 1);
    const rows = await rowsOf(store);
    assert.equal(rows.length, 4);
    assert.ok(
      rows.some(
        (r) => r.path === "b.bin" && r.anchor && "startS" in r.anchor && r.anchor.startS === 0,
      ),
    );
  });

  it("counts media seconds before submitting, and nothing once the job is done", async () => {
    const store = new MemoryStore();
    const script = newScript();
    const embedder = jobEmbedder(1000, script);
    const source = sourceOf({ a: [clip("film"), { view: "voice", kind: "audio", audio: wav(7) }] });
    const o = {
      store,
      embedders: [embedder],
      source,
      fields: {},
      tree: "t",
      measure: () => ({}),
    };
    const before = await pendingWork(o);
    assert.equal(before.video, 1);
    assert.equal(before.audio, 1);
    assert.equal(before.spaces[0]?.measured?.videoS, 4);
    assert.equal(before.spaces[0]?.measured?.audioS, 7);
    assert.equal(script.submitted.length, 0);
    await refreshTree({ ...o, embedders: [embedder] });
    const after = await pendingWork({ ...o, rebuild: true });
    assert.equal(after.video + after.audio, 0);
  });

  it("caches a single span-less segment as a plain vector", async () => {
    const store = new MemoryStore();
    const script = newScript(() => ({ status: "ready", segments: [{ vector: vec(0, 1) }] }));
    await run(store, jobEmbedder(1000, script), sourceOf({ a: [clip("film")] }));
    assert.equal((await rowsOf(store)).length, 0);
    const own = (await store.query({ limit: 100 }))
      .map((h) => h.row)
      .find((r) => r.view === "clip" && r.viewKind === "video");
    assert.deepEqual([...(own!.vectors!.jobs as Float32Array)], [0, 1]);
    assert.deepEqual(
      await store.jobs("/t/jobs@1", [{ sha256: await hashOf("film"), view: "#video" }]),
      [],
    );
  });
});

async function hashOf(s: string): Promise<string> {
  const { sha256Hex } = await import("../../src/source.ts");
  return sha256Hex(bytes(s));
}
