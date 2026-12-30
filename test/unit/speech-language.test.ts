import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import type { Source } from "../../src/source.ts";
import type {
  AudioInput,
  TranscribeOptions,
  Transcriber,
  Transcript,
} from "@clockgrove/groveconvert/media";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { MEDIA_FIELDS } from "../helpers/media.ts";
import { spoken, spokenWav } from "../helpers/wav.ts";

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
  readonly paid: boolean;
  readonly leavesMachine = false;
  readonly languages: (string | undefined)[] = [];
  readonly heard: string[][] = [];
  private readonly inner = new ScriptedTranscriber();
  constructor(paid = false) {
    this.paid = paid;
  }
  async transcribe(audio: AudioInput, options: TranscribeOptions = {}): Promise<Transcript> {
    this.languages.push(options.language);
    const transcript = await this.inner.transcribe(audio);
    this.heard.push(transcript.segments.map((s) => s.text));
    return transcript;
  }
}

describe("speech language", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  after(async () => {
    for (const l of locals) await l.close();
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
      store: new MemoryStore(),
      ...(language !== undefined && { language }),
    });
    locals.push(local);
    return local;
  }

  it("transcribes each document whole, in the collection's language", async () => {
    const t = new Recording();
    const local = await open(t, "de");
    await syncSource(local, talks());
    assert.deepEqual(t.languages, ["de", "de"]);
    assert.deepEqual(t.heard, Object.values(TALKS));
    assert.equal((await local.describe()).transcriber?.language, "de");
  });

  it("leaves the language to the transcriber when the collection names none", async () => {
    const t = new Recording();
    const local = await open(t);
    await syncSource(local, talks());
    assert.deepEqual(t.languages, [undefined, undefined]);
    assert.equal((await local.describe()).transcriber?.language, undefined);
  });

  it("refuses an unnamed gated transcriber before it hears anything", async () => {
    const t = new Recording(true);
    const local = await open(t);
    await assert.rejects(
      () => syncSource(local, talks()),
      (e) => e instanceof GroveIndexError && e.code === "invalid_input",
    );
    assert.equal(t.languages.length, 0);
  });

  it("passes the language on a put", async () => {
    const t = new Recording();
    const local = await open(t, "es");
    await local.put({
      id: "clip",
      bytes: Buffer.from(spokenWav("hola")).toString("base64"),
      mediaType: "audio/wav",
    });
    assert.deepEqual(t.languages, ["es"]);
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
    assert.equal(await t.detectLanguage(spoken("x [lang:de] guten tag")), "de");
    const bad = spoken(`${"[lang:!".repeat(50_000)} [lang:fr]`);
    const started = performance.now();
    assert.equal(await t.detectLanguage(bad), "fr");
    assert.ok(performance.now() - started < 1000, "took over a second");
  });
});
