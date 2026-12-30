import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { IndexHit } from "../../src/contract/find.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import type { LoadedView, Source } from "../../src/source.ts";
import type { AudioInput, Transcriber, Transcript } from "@clockgrove/groveconvert/media";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { MEDIA_FIELDS } from "../helpers/media.ts";
import { spokenWav } from "../helpers/wav.ts";

class Recording implements Transcriber {
  readonly id = "recording-transcriber";
  readonly revision = "1";
  readonly paid: boolean;
  readonly leavesMachine = false;
  calls = 0;
  private readonly inner = new ScriptedTranscriber();
  constructor(paid = false) {
    this.paid = paid;
  }
  transcribe(audio: AudioInput): Promise<Transcript> {
    this.calls++;
    return this.inner.transcribe(audio);
  }
}

const audio = (lines: string): LoadedView => ({
  view: "audio",
  kind: "audio",
  anchor: { startS: 0, endS: 10 },
  audio: spokenWav(lines),
});

const OWN: LoadedView[] = [
  audio("the publisher never says this aloud"),
  {
    view: "t0",
    kind: "transcript",
    anchor: { startS: 2, endS: 6 },
    text: "welcome to the orchard podcast",
  },
  {
    view: "t1",
    kind: "transcript",
    anchor: { startS: 6, endS: 9 },
    text: "today we prune the pear trees",
  },
];

function source(): Source {
  const views = new Map<string, LoadedView[]>([
    ["episode", OWN],
    ["plain", [audio("whistling kettle in the kitchen")]],
  ]);
  const only = (ids: string[]): Source => ({
    async list() {
      return ids.map((id) => ({
        id,
        uri: `doc://${id}`,
        path: id,
        text: id,
        fields: { kind: "fixture" },
        version: "v1",
      }));
    },
    async load(doc) {
      return {
        bytes: new Uint8Array(),
        sha256: `${doc.id}@v1`,
        views: views.get(doc.id) ?? [],
      };
    },
    head: async () => "head-1",
  });
  return only(["episode", "plain"]);
}

describe("a document that brings its own transcript", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open(t: Transcriber) {
    const dir = await tempDir("own-transcript");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber: t,
      fields: MEDIA_FIELDS,
      store: new MemoryStore(),
    });
    locals.push(local);
    return local;
  }

  const only = (s: Source, id: string): Source => ({
    ...s,
    list: async () => (await s.list()).filter((d) => d.id === id),
  });

  it("is never transcribed, and its transcript views are found with their anchors", async () => {
    const t = new Recording();
    const local = await open(t);
    const owned = only(source(), "episode");
    assert.equal((await pendingSource(local, owned)).transcribeS, 0);
    const r = await syncSource(local, owned);
    assert.equal(t.calls, 0);
    assert.equal(r.transcribedS, 0);
    const found = await local.find({ words: "prune the pear trees", limit: 5 });
    const hit = found.hits.find((h) => h.id === "episode") as IndexHit;
    assert.equal(hit.media, "transcript");
    assert.deepEqual(hit.anchor, { startS: 6, endS: 9 });
  });

  it("does not refuse an unnamed gated transcriber", async () => {
    const t = new Recording(true);
    const local = await open(t);
    const owned = only(source(), "episode");
    assert.equal((await pendingSource(local, owned)).transcribeS, 0);
    await syncSource(local, owned);
    assert.equal(t.calls, 0);
  });

  it("leaves a document with audio only to the transcriber", async () => {
    const t = new Recording();
    const local = await open(t);
    const both = source();
    assert.ok((await pendingSource(local, both)).transcribeS > 0);
    const r = await syncSource(local, both);
    assert.equal(t.calls, 1);
    assert.equal(r.transcribedS, 10);
    const found = await local.find({ words: "whistling kettle", limit: 5 });
    assert.ok(found.hits.some((h) => h.id === "plain" && h.media === "transcript"));
  });
});
