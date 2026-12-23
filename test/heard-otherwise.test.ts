import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { folderSource } from "../src/folder.ts";
import { syncSource } from "../src/index.ts";
import { LocalIndex } from "../src/local.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder, ScriptedTranscriber } from "../src/scripted.ts";
import type { AudioInput } from "../src/transcriber.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { spokenWav } from "./helpers/wav.ts";

const dirs: string[] = [];
const temp = async (name: string) => {
  const dir = await tempDir(name);
  dirs.push(dir);
  return dir;
};
after(() => cleanup(...dirs));

/** Hears what the clip says, then its own name, and counts what it was asked. */
class Model extends ScriptedTranscriber {
  override readonly id: never;
  heard = 0;
  constructor(id: string) {
    super();
    this.id = id as never;
  }
  override async transcribe(audio: AudioInput) {
    this.heard++;
    const { segments, ...rest } = await super.transcribe(audio);
    return { ...rest, segments: segments.map((s) => ({ ...s, text: `${s.text} ${this.id}` })) };
  }
}

async function setUp() {
  const folder = await temp("heard");
  await writeFile(join(folder, "talk.wav"), spokenWav("copper lantern"));
  await writeFile(join(folder, "notes.md"), "# Notes\n\nA granite bridge.\n");
  const dir = await temp("heard-index");
  const open = (transcriber?: ScriptedTranscriber, language?: string) =>
    LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(),
      spaces: [new ScriptedAudioEmbedder(512)],
      ...(transcriber && { transcriber }),
      ...(language !== undefined && { language }),
      fields: { folder: "string", name: "string", ext: "string", size: "number", media: "string" },
    });
  const words = async (index: LocalIndex, id: string) =>
    (await index.find({ words: "copper lantern", passages: 5 })).hits
      .filter((h) => h.id === id)
      .flatMap((h) => h.passages ?? [])
      .filter((p) => p.media === "transcript")
      .map((p) => p.text);
  return { open, words, source: () => folderSource(folder) };
}

it("another speech model hears the recordings again, and nothing else is read again", async () => {
  const { open, words, source } = await setUp();
  const first = await open(new Model("first"));
  assert.equal((await syncSource(first, source())).written, 2);
  assert.equal((await syncSource(first, source())).written, 0);
  assert.equal((await first.status()).heardOtherwise, undefined);
  first.close();

  const model = new Model("second");
  const second = await open(model);
  const stale = await second.status();
  assert.deepEqual(stale.heardOtherwise, { documents: 1, pushed: 0, pushedIds: [] });
  assert.equal(stale.fresh, false);
  const again = await syncSource(second, source());
  assert.deepEqual([again.written, again.embeddedAudio, model.heard], [1, 0, 1]);
  assert.deepEqual(await words(second, "talk.wav"), ["copper lantern second"]);
  assert.equal((await second.status()).fresh, true);
  assert.equal((await syncSource(second, source())).written, 0);
  second.close();
});

it("a language counts as another hearing, and so does a first speech model", async () => {
  const { open, words, source } = await setUp();
  const deaf = await open();
  await syncSource(deaf, source());
  deaf.close();
  for (const [language, written] of [
    [undefined, 1],
    ["fr", 1],
    ["fr", 0],
  ] as const) {
    const index = await open(new Model("one"), language);
    assert.equal((await syncSource(index, source())).written, written, language);
    assert.deepEqual(await words(index, "talk.wav"), ["copper lantern one"]);
    index.close();
  }
});

it("without a speech model the words already heard are kept", async () => {
  const { open, words, source } = await setUp();
  const first = await open(new Model("first"));
  await syncSource(first, source());
  first.close();
  const deaf = await open();
  assert.equal((await deaf.status()).fresh, true);
  assert.equal((await syncSource(deaf, source())).written, 0);
  assert.deepEqual(await words(deaf, "talk.wav"), ["copper lantern first"]);
  deaf.close();
});

it("names the pushed recordings another model heard, and putting one again replaces its words", async () => {
  const { open, words } = await setUp();
  const talk = {
    id: "pushed",
    bytes: Buffer.from(spokenWav("copper lantern")).toString("base64"),
    mediaType: "audio/wav",
  };
  const note = { id: "note", markdown: "A granite bridge." };
  const first = await open(new Model("first"));
  await first.put([talk, note]);
  await first.patch("pushed", { folder: "talks" });
  first.close();

  const second = await open(new Model("second"));
  assert.deepEqual((await second.status()).heardOtherwise, {
    documents: 1,
    pushed: 1,
    pushedIds: ["pushed"],
  });
  const put = await second.put([talk, note]);
  assert.deepEqual([put.writtenIds, put.unchangedIds], [["pushed"], ["note"]]);
  assert.deepEqual(await words(second, "pushed"), ["copper lantern second"]);
  assert.equal((await second.status()).heardOtherwise, undefined);

  second.close();
  const third = await open(new Model("third"));
  const { job } = await third.submit({ documents: [talk, note] });
  const done = await (await third.jobs()).wait(job);
  assert.equal(done.outcome, "committed");
  assert.deepEqual(await words(third, "pushed"), ["copper lantern third"]);
  third.close();
});
