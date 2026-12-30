import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { IndexHit } from "../../src/contract/find.ts";
import type { Index } from "../../src/contract/index-interface.ts";
import { findAcross } from "../../src/find-across.ts";
import { toBase64 } from "../../src/portable.ts";
import { pendingSource, syncSource } from "../../src/sync-source.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { openClient } from "../helpers/client.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import type { Store } from "../../src/store.ts";
import { spokenWav } from "../helpers/wav.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { jsonIndex } from "../helpers/json-index.ts";
import {
  CountedEmbedder,
  CountedTranscriber,
  MEDIA_FIELDS,
  mediaSource,
  WINDOW_LINES,
  WINDOWS,
} from "../helpers/media.ts";

const TEST_KEY = bearer;
const KEY_VARIABLE = "GROVEINDEX_SPACES_TEST_KEY";
process.env[KEY_VARIABLE] = TEST_KEY;

const IMAGE_SPACE = "scripted";
const AUDIO_SPACE = "scripted-audio";
const bytes = (caption: string): Uint8Array => new Uint8Array(Buffer.from(caption));

for (const backend of ["local", "json", "server"] as const) {
  describe(`two vector spaces and timed views over the ${backend} backend`, () => {
    const dirs: string[] = [];
    const locals: LocalIndex[] = [];
    const servers: RunningServer[] = [];

    after(async () => {
      for (const s of servers) await s.close();
      for (const l of locals) await l.close();
      await cleanup(...dirs);
    });

    async function open(collection = "media", store?: Store) {
      const dir = await tempDir("spaces-store");
      dirs.push(dir);
      const embedder = new CountedEmbedder(new ScriptedEmbedder(768));
      const audioSpace = new CountedEmbedder(new ScriptedAudioEmbedder(512));
      const transcriber = new CountedTranscriber(new ScriptedTranscriber());
      const local = await LocalIndex.open({
        dir,
        collection,
        embedder,
        spaces: [audioSpace],
        transcriber,
        fields: MEDIA_FIELDS,
        ...(store !== undefined && { store }),
      });
      locals.push(local);
      const reset = () => {
        embedder.reset();
        audioSpace.reset();
        transcriber.calls = 0;
      };
      const work = () => embedder.total + audioSpace.total + transcriber.calls;
      if (backend === "server") {
        const server = await startServer({ indexes: [local], keys, host: "127.0.0.1" });
        servers.push(server);
        const index = await openClient({
          url: server.url,
          keyVariable: KEY_VARIABLE,
          collection,
        });
        return {
          index: index as Index,
          local,
          server,
          embedder,
          audioSpace,
          transcriber,
          reset,
          work,
        };
      }
      const index = backend === "json" ? jsonIndex(local) : (local as Index);
      return { index, local, server: undefined, embedder, audioSpace, transcriber, reset, work };
    }

    async function synced() {
      const o = await open();
      const media = mediaSource();
      await syncSource(o.index, media.source);
      return { ...o, media };
    }

    const idsOf = (hits: IndexHit[]) => hits.map((h) => h.id);

    it("describes both spaces, the media it ranks and its transcriber", async () => {
      const { index, embedder, audioSpace, transcriber } = await open();
      const d = await index.describe();
      assert.deepEqual(d.embedder, {
        id: embedder.id,
        revision: embedder.revision,
        dimension: 768,
        paid: false,
      });
      assert.deepEqual(d.spaces, [
        { id: IMAGE_SPACE, revision: "1", dimension: 768, paid: false, inputs: ["image", "text"] },
        { id: AUDIO_SPACE, revision: "1", dimension: 512, paid: false, inputs: ["audio", "text"] },
      ]);
      assert.equal(audioSpace.dimension, 512);
      assert.deepEqual(d.media, ["image", "audio", "text"]);
      assert.deepEqual(d.transcriber, { id: transcriber.id, revision: transcriber.revision });
    });

    it("records one embedder per space in its store", async () => {
      const store = new MemoryStore();
      const { index } = await open("media", store);
      await syncSource(index, mediaSource().source);
      const records = await store.embedders();
      assert.deepEqual(records.map((r) => [r.id, r.dimension]).sort(), [
        [IMAGE_SPACE, 768],
        [AUDIO_SPACE, 512],
      ]);
      const status = await index.status();
      assert.equal(status.recordedEmbedder?.id, IMAGE_SPACE);
    });

    it("counts pending work per space without embedding or transcribing", async () => {
      const { index, reset, work } = await open();
      const media = mediaSource();
      reset();
      const p = await pendingSource(index, media.source);
      assert.equal(p.spaces.length, 2);
      const image = p.spaces.find((s) => s.space === IMAGE_SPACE);
      const audio = p.spaces.find((s) => s.space === AUDIO_SPACE);
      assert.equal(image?.images, 2);
      assert.equal(image?.audio, 0);
      assert.equal(audio?.audio, 2);
      assert.equal(audio?.images, 0);
      assert.ok((image?.texts ?? 0) > 0);
      assert.ok((audio?.texts ?? 0) > 0);
      assert.equal(p.audioWindows, 2);
      assert.equal(p.transcribeS, 20);
      assert.equal(work(), 0);
    });

    it("syncs everything, then nothing, then only the document whose version changed", async () => {
      const { index, media, reset, embedder, audioSpace, transcriber } = await synced();
      assert.equal((await index.status()).documents, 4);

      reset();
      const again = await syncSource(index, media.source);
      assert.equal(again.written, 0);
      assert.equal(embedder.total + audioSpace.total + transcriber.calls, 0);

      media.change("img/boat", "v2", [{ view: "", image: Buffer.from("green kayak on a river") }]);
      const changed = await syncSource(index, media.source);
      assert.equal(changed.written, 1);
      assert.equal(embedder.count.images, 1);
      assert.equal(audioSpace.count.audio, 0);
      assert.equal(transcriber.calls, 0);
      const found = await index.find({ words: "green kayak", limit: 1 });
      assert.equal(found.hits[0]?.id, "img/boat");

      reset();
      const retimed = await syncSource(index, media.source);
      assert.equal(retimed.written, 0);
      media.change("talk/interview", "v2");
      const same = await syncSource(index, media.source);
      assert.equal(same.written, 1);
      assert.equal(transcriber.calls, 1);
      assert.equal(audioSpace.count.audio, 0);
    });

    it("transcribes, and reports it, when an audio document is first synced", async () => {
      const { index, transcriber } = await open();
      const result = await syncSource(index, mediaSource().source);
      assert.equal(transcriber.calls, 1);
      assert.equal(result.embeddedAudio, 2);
      assert.equal(result.transcribedS, 20);
    });

    it("ranks one find by words in both spaces, one hit per document, with media and anchors", async () => {
      const { index } = await synced();

      const found = await index.find({ words: "foghorn" });
      assert.equal(found.hits[0]?.id, "talk/interview");
      assert.equal(new Set(idsOf(found.hits)).size, found.hits.length);
      const signals = found.hits[0]?.signals ?? [];
      assert.ok(signals.some((s) => s.space === IMAGE_SPACE));
      assert.ok(signals.some((s) => s.space === AUDIO_SPACE));
      assert.ok(signals.some((s) => s.signal === "words-audio" && s.space === AUDIO_SPACE));
      assert.ok(signals.some((s) => s.signal === "words-fulltext"));

      const window = await index.find({ words: "foghorn", filter: [], limit: 1 });
      const hit = window.hits[0] as IndexHit;
      assert.ok(hit.media === "audio" || hit.media === "transcript");
      assert.deepEqual(
        hit.anchor,
        hit.media === "audio" ? { startS: 0, endS: 10 } : { startS: 0, endS: 5 },
      );

      const second = await index.find({ words: "storm warning for the coast", limit: 1 });
      const late = second.hits[0] as IndexHit;
      assert.equal(late.id, "talk/interview");
      assert.deepEqual(
        late.anchor,
        late.media === "audio" ? { startS: 30, endS: 40 } : { startS: 35, endS: 40 },
      );

      const lamp = await index.find({ words: "lighthouse keeper repairs the lamp", limit: 1 });
      const lampHit = lamp.hits[0] as IndexHit;
      assert.deepEqual(
        lampHit.anchor,
        lampHit.media === "audio" ? { startS: 30, endS: 40 } : { startS: 30, endS: 35 },
      );
    });

    it("anchors a transcript hit at its segment, offset by its window", async () => {
      const { index } = await synced();
      const found = await index.find({ words: "ships wait outside the bay", limit: 5 });
      const hit = found.hits.find((h) => h.id === "talk/interview") as IndexHit;
      assert.ok(hit.media === "transcript" || hit.media === "audio");
      if (hit.media === "transcript") assert.deepEqual(hit.anchor, { startS: 5, endS: 10 });
      const stormy = await index.find({ words: "storm warning", limit: 5 });
      const storm = stormy.hits.find((h) => h.id === "talk/interview") as IndexHit;
      if (storm.media === "transcript") assert.deepEqual(storm.anchor, { startS: 35, endS: 40 });
      else assert.deepEqual(storm.anchor, { startS: 30, endS: 40 });
    });

    it("carries the section or page anchor of a text view", async () => {
      const { index } = await synced();
      const ladder = await index.find({ words: "three points of contact on a ladder", limit: 1 });
      assert.equal(ladder.hits[0]?.id, "notes/handbook");
      assert.equal(ladder.hits[0]?.media, "text");
      assert.deepEqual(ladder.hits[0]?.anchor, { section: ["Safety", "Ladders"] });
      assert.equal(ladder.hits[0]?.view, "ladders");

      const page = await index.find({ words: "quarterly budget scaffolding rental", limit: 1 });
      assert.equal(page.hits[0]?.id, "notes/handbook");
      assert.deepEqual(page.hits[0]?.anchor, { page: 3 });
    });

    it("finds an image by words in the image space and carries its media", async () => {
      const { index } = await synced();
      const found = await index.find({ words: "red lantern glowing", limit: 1 });
      assert.equal(found.hits[0]?.id, "img/lantern");
      assert.equal(found.hits[0]?.media, "image");
      assert.equal(found.hits[0]?.anchor, undefined);
      assert.ok(found.hits[0]?.signals.some((s) => s.signal === "words-image"));
    });

    it("answers every hit at a view its source loaded, even when the document's text ranked it", async () => {
      const { index } = await synced();
      for (const words of [
        "lantern photograph",
        "boat photograph",
        "interview recording",
        "handbook",
      ]) {
        const found = await index.find({ words, limit: 10 });
        assert.ok(found.hits.length > 0);
        for (const hit of found.hits) {
          assert.ok(!hit.view.includes("#text"), `${words}: ${hit.id} answers at ${hit.view}`);
          if (hit.id.startsWith("img/")) {
            assert.deepEqual([hit.view, hit.media], ["", "image"], `${words}: ${hit.id}`);
          }
          // Where full text finds the words in the transcript, that moment answers; else an audio window.
          if (hit.id === "talk/interview") {
            assert.match(hit.view, /^(window-\d|t\d)/);
            assert.equal(
              hit.media,
              hit.view.startsWith("t") ? "transcript" : "audio",
              `${words}: ${hit.id}`,
            );
          }
          if (hit.id === "notes/handbook") assert.ok(["ladders", "page-3"].includes(hit.view));
        }
      }
    });

    it("ranks and gives example vectors only by stored image or audio vectors", async () => {
      const { index } = await synced();
      const r = await index.outliers({
        ids: ["img/lantern", "img/boat", "notes/handbook", "talk/interview"],
      });
      assert.equal(r.members, 2, "only the images hold an image-space media vector");
      assert.equal(await index.exampleVector({ id: "notes/handbook" }, IMAGE_SPACE), null);
      assert.equal(await index.exampleVector({ id: "talk/interview" }, IMAGE_SPACE), null);
    });

    it("ranks by an audio example, a vector naming its space and a stored document", async () => {
      const { index } = await synced();
      const clip = Buffer.from(WINDOW_LINES[0].join("\n"));
      const byAudio = await index.find({ like: { audio: toBase64(clip) }, limit: 3 });
      assert.equal(byAudio.hits[0]?.id, "talk/interview");
      assert.ok(
        byAudio.hits[0]?.signals.some((s) => s.signal === "example" && s.space === AUDIO_SPACE),
      );

      const [vector] = await new ScriptedAudioEmbedder(512).embedTexts([WINDOW_LINES[1].join(" ")]);
      const byVector = await index.find({
        like: { vector: Array.from(vector as Float32Array), space: AUDIO_SPACE },
        limit: 3,
      });
      assert.equal(byVector.hits[0]?.id, "talk/interview");

      await assert.rejects(
        index.find({
          like: { vector: Array.from({ length: 768 }, () => 0.1), space: AUDIO_SPACE },
        }),
        (e) => e instanceof GroveIndexError && e.code === "invalid_input",
      );

      const byId = await index.find({ like: { id: "talk/interview" }, limit: 3 });
      assert.equal(byId.hits[0]?.id, "talk/interview");
      assert.equal((await index.exampleVector({ id: "talk/interview" }, AUDIO_SPACE))?.length, 512);
      assert.equal((await index.exampleVector({ id: "img/boat" }, IMAGE_SPACE))?.length, 768);
    });

    it("fuses both spaces' signals across two indexes", async () => {
      const a = await open("a");
      const b = await open("b");
      const media = mediaSource();
      await syncSource(a.index, media.only(["img/lantern", "talk/interview"]));
      await syncSource(b.index, media.only(["img/boat", "notes/handbook"]));
      const found = await findAcross([a.index, b.index], { words: "foghorn", limit: 5 });
      assert.equal(found.hits[0]?.id, "talk/interview");
      assert.equal(found.hits[0]?.collection, "a");
      const signals = found.hits[0]?.signals ?? [];
      assert.ok(signals.some((s) => s.space === IMAGE_SPACE));
      assert.ok(signals.some((s) => s.signal === "words-audio" && s.space === AUDIO_SPACE));
      const collections = new Set(found.hits.map((h) => h.collection));
      assert.equal(collections.size, 2);
    });

    it("weighs an example found in two spaces as one input when only one index has hits", async () => {
      const a = await open("a");
      const empty = await open("empty");
      const media = mediaSource();
      media.change("talk/interview", "v2", [
        { view: "still", image: bytes("harbour lighthouse at dusk") },
        {
          view: "window-0",
          kind: "audio",
          anchor: WINDOWS[0],
          audio: spokenWav(WINDOW_LINES[0].join("\n")),
        },
      ]);
      await syncSource(a.index, media.source);
      await syncSource(empty.index, media.only([]));
      const query = { words: "lantern", like: { id: "talk/interview" }, limit: 4 };
      const own = await a.index.find(query);
      const across = await findAcross([a.index, empty.index], query);
      const view = (hits: IndexHit[]) =>
        hits.map((h) => ({
          id: h.id,
          score: h.score,
          signals: h.signals.map((x) => JSON.stringify(x)).sort(),
        }));
      assert.deepEqual(view(across.hits), view(own.hits));
      const example = across.hits.find((h) => h.id === "talk/interview");
      const spaces = example?.signals.filter((s) => s.signal === "example").map((s) => s.space);
      assert.deepEqual(new Set(spaces), new Set([IMAGE_SPACE, AUDIO_SPACE]));
    });

    if (backend === "server") {
      it("takes vectors from a caller that embeds both spaces, and the server embeds nothing", async () => {
        const { local, server, reset, work } = await open("caller");
        const remote = await openClient({
          url: (server as RunningServer).url,
          keyVariable: KEY_VARIABLE,
          collection: "caller",
          embedder: new ScriptedEmbedder(768),
          spaces: [new ScriptedAudioEmbedder(512)],
        });
        reset();
        const result = await syncSource(remote, mediaSource().source);
        assert.equal(result.written, 4);
        assert.equal(work(), 0);
        assert.equal((await remote.status()).documents, 4);

        const found = await remote.find({ words: "red lantern glowing", limit: 1 });
        assert.equal(found.hits[0]?.id, "img/lantern");
        assert.equal(found.hits[0]?.media, "image");
        const talk = await remote.find({ words: "foghorn", limit: 5 });
        const talkHit = talk.hits.find((h) => h.id === "talk/interview") as IndexHit;
        assert.ok(
          talkHit.signals.some((s) => s.signal === "words-audio" && s.space === AUDIO_SPACE),
        );
        assert.deepEqual(talkHit.anchor, { startS: 0, endS: 10 });
        const ladder = await remote.find({
          words: "three points of contact on a ladder",
          limit: 1,
        });
        assert.deepEqual(ladder.hits[0]?.anchor, { section: ["Safety", "Ladders"] });
        assert.equal((await local.describe()).spaces.length, 2);
      });

      it("refuses a caller whose spaces differ from the server's", async () => {
        const { server } = await open("mismatch");
        const remote = await openClient({
          url: (server as RunningServer).url,
          keyVariable: KEY_VARIABLE,
          collection: "mismatch",
          embedder: new ScriptedEmbedder(768),
        });
        await assert.rejects(
          syncSource(remote, mediaSource().source),
          (e) => e instanceof GroveIndexError && e.code === "embedder_changed",
        );
      });
    }
  });
}

it("a search does not embed its words for a space the index holds nothing for", async () => {
  const dir = await tempDir("spaces-empty");
  const audioSpace = Object.assign(new CountedEmbedder(new ScriptedAudioEmbedder(512)), {
    inputs: ["audio"],
  });
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(768),
    spaces: [audioSpace],
    fields: {},
  });
  try {
    await index.put([
      { id: "harbour", markdown: "The harbour ferry leaves at dusk." },
      { id: "windmill", markdown: "A windmill beside the harbour." },
    ]);
    const words = { words: "harbour ferry" };
    const { hits } = await index.find(words);
    assert.equal(audioSpace.count.texts, 0);
    // Embedded all the same, it gives the same answer.
    const { store } = index as unknown as { store: Store };
    const mayHold = store.mayHold!.bind(store);
    store.mayHold = async () => true;
    assert.deepEqual((await index.find(words)).hits, hits);
    assert.equal(audioSpace.count.texts, 1);
    store.mayHold = mayHold;
    await index.put({
      id: "talk",
      bytes: toBase64(spokenWav("harbour ferry")),
      mediaType: "audio/wav",
    });
    const found = (await index.find(words)).hits.find(({ id }) => id === "talk");
    assert.ok(found?.signals.some(({ signal }) => signal === "words-audio"));
  } finally {
    await index.close();
    await cleanup(dir);
  }
});
