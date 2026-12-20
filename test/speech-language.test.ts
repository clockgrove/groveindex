import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { syncSource } from "../src/contract.ts";
import { GroveIndexError } from "../src/errors.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { Source } from "../src/source.ts";
import type { Transcriber, TranscriptSegment } from "../src/transcriber.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { MEDIA_FIELDS } from "./helpers/media.ts";
import { spokenWav } from "./helpers/wav.ts";

const TALKS: Record<string, string[]> = {
  "talk/one": ["[lang:de] guten tag", "wie geht es dir"],
  "talk/two": ["[lang:fr] bonjour", "comment allez vous"],
};

function talks(): Source {
  const ids = Object.keys(TALKS);
  return {
    list: async () =>
      ids.map((id) => ({ id, uri: `doc://${id}`, path: id, version: "v1", text: id })),
    load: async (doc) => ({
      bytes: new Uint8Array(),
      views: (TALKS[doc.id] as string[]).map((line, i) => ({
        view: `window-${i}`,
        kind: "audio" as const,
        anchor: { startS: i * 10, endS: i * 10 + 10 },
        audio: spokenWav(line),
      })),
    }),
  };
}

class Recording implements Transcriber {
  readonly id = "recording-transcriber";
  readonly revision = "1";
  readonly paid?: boolean;
  readonly detectLanguage?: (audio: Uint8Array) => Promise<string | undefined>;
  readonly options: ({ language?: string } | undefined)[] = [];
  detections = 0;
  private readonly inner = new ScriptedTranscriber();
  constructor(o: { detects?: boolean; paid?: boolean } = {}) {
    if (o.paid) this.paid = true;
    if (o.detects !== false) {
      this.detectLanguage = async (audio) => {
        this.detections++;
        return this.inner.detectLanguage(audio);
      };
    }
  }
  transcribe(audio: Uint8Array, options?: { language?: string }): Promise<TranscriptSegment[]> {
    this.options.push(options);
    return this.inner.transcribe(audio, options);
  }
}

describe("speech language", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) l.close();
    await cleanup(...dirs);
  });

  async function open(transcriber: Transcriber, language?: string) {
    const dir = await tempDir("speech-language");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(768),
      spaces: [new ScriptedAudioEmbedder(512)],
      transcriber,
      fields: MEDIA_FIELDS,
      store: new MemoryStore(MEDIA_FIELDS),
      ...(language !== undefined && { language }),
    });
    locals.push(local);
    return local;
  }

  it("transcribes every window in the collection's language and never detects", async () => {
    const t = new Recording();
    const local = await open(t, "de");
    await syncSource(local, talks());
    assert.deepEqual(t.options, Array(4).fill({ language: "de" }));
    assert.equal(t.detections, 0);
    assert.equal((await local.describe()).transcriber?.language, "de");
  });

  it("detects once per document and gives each document its own language", async () => {
    const t = new Recording();
    const local = await open(t);
    await syncSource(local, talks());
    assert.equal(t.detections, 2);
    assert.deepEqual(t.options, [
      { language: "de" },
      { language: "de" },
      { language: "fr" },
      { language: "fr" },
    ]);
    assert.equal((await local.describe()).transcriber?.language, undefined);
  });

  it("names no language for a transcriber that cannot detect", async () => {
    const t = new Recording({ detects: false });
    const local = await open(t);
    await syncSource(local, talks());
    assert.deepEqual(t.options, Array(4).fill({}));
  });

  it("refuses an unnamed gated transcriber before detecting", async () => {
    const t = new Recording({ paid: true });
    const local = await open(t);
    await assert.rejects(
      () => syncSource(local, talks()),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    assert.equal(t.detections, 0);
    assert.equal(t.options.length, 0);
  });

  it("passes the language on a put", async () => {
    const t = new Recording();
    const local = await open(t, "es");
    await local.put({
      id: "clip",
      bytes: Buffer.from(spokenWav("hola")).toString("base64"),
      mediaType: "audio/wav",
    });
    assert.deepEqual(t.options, [{ language: "es" }]);
    assert.equal(t.detections, 0);
  });

  it("refuses a blank language at open", async () => {
    await assert.rejects(
      () => open(new Recording(), "  "),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
  });
});

describe("ScriptedTranscriber.detectLanguage", () => {
  it("reads the marker, and scans many unclosed markers in linear time", async () => {
    const t = new ScriptedTranscriber();
    assert.equal(await t.detectLanguage(Buffer.from("x [lang:de] guten tag")), "de");
    const bad = Buffer.from(`${"[lang:!".repeat(50_000)} [lang:fr]`);
    const started = performance.now();
    assert.equal(await t.detectLanguage(bad), "fr");
    assert.ok(performance.now() - started < 1000, "took over a second");
  });
});
