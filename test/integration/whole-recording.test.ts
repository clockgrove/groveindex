import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { AudioInput, Transcript } from "@clockgrove/groveconvert/media";
import type { Index } from "../../src/contract/index-interface.ts";
import { syncSource } from "../../src/sync-source.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import {
  ScriptedAudioEmbedder,
  ScriptedEmbedder,
  ScriptedTranscriber,
} from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import { bearer, keys } from "../helpers/access.ts";
import { openClient } from "../helpers/client.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const keyVariable = "GROVEINDEX_WHOLE_RECORDING_KEY";
process.env[keyVariable] = bearer;

/** Keeps where each piece of each recording it is given starts. */
class Listening extends ScriptedTranscriber {
  readonly recordings: number[][] = [];
  override transcribe(audio: AudioInput): Promise<Transcript> {
    const starts: number[] = [];
    this.recordings.push(starts);
    async function* heard() {
      for await (const piece of "samples" in audio ? [audio] : audio) {
        starts.push(piece.startS ?? 0);
        yield piece;
      }
    }
    return super.transcribe(heard());
  }
}

describe("a recording is transcribed whole", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open() {
    const root = await tempDir("whole-root");
    const dir = await tempDir("whole-index");
    dirs.push(root, dir);
    const transcriber = new Listening();
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(),
      spaces: [new ScriptedAudioEmbedder()],
      transcriber,
      fields: FOLDER_FIELDS,
    });
    locals.push(local);
    return { root, local, transcriber, source: folderSource(root, { env: { PATH: "" } }) };
  }

  // The 10-second edge falls inside "harbour".
  const across = spokenWav("the harbour foghorn", { leadS: 10 - 8 / 48_000 });

  async function check(index: Index, opened: Awaited<ReturnType<typeof open>>) {
    const { root, source, transcriber } = opened;
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "talk.wav"), across);
    const sync = await syncSource(index, source);
    assert.deepEqual(transcriber.recordings, [[0, 10]]);
    assert.ok(Math.abs(sync.transcribedS - 10) < 0.01);
    const [hit] = (await index.find({ words: "harbour", limit: 1 })).hits;
    assert.equal(hit?.media, "transcript");
    assert.equal(hit?.text, "the harbour foghorn");

    // Longer now: the server holds a vector for the first piece, and is still sent every piece.
    transcriber.recordings.length = 0;
    const longer = Buffer.concat([across, new Uint8Array(12 * 48_000 * 2)]);
    longer.writeUInt32LE(longer.length - 44, 40);
    await writeFile(join(root, "talk.wav"), longer);
    const again = await syncSource(index, source);
    assert.deepEqual(transcriber.recordings, [[0, 10, 20]]);
    assert.ok(again.embeddedAudio < 3, "the first piece's vector is reused");
  }

  it("so a word on the edge of two pieces is found, on this machine", async () => {
    const opened = await open();
    await check(opened.local, opened);
  });

  it("and through a server, which joins the pieces the client sends", async () => {
    const opened = await open();
    const server = await startServer({ indexes: [opened.local], keys });
    servers.push(server);
    await check(await openClient({ url: server.url, keyVariable }), opened);
  });
});
