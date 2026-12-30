import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { main } from "../../src/cli.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { syncSource } from "../../src/sync-source.ts";
import type { AudioInput } from "../../src/transcriber.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { spokenWav } from "../helpers/wav.ts";

const whisper =
  "This processor lacks the VNNI instructions, without which Whisper can leave out speech, above all speech that repeats";

for (const message of [whisper, "Some speech may be missing"]) {
  class Lossy extends ScriptedTranscriber {
    override async transcribe(audio: AudioInput) {
      return {
        ...(await super.transcribe(audio)),
        warnings: [{ code: "speech_may_be_missing" as const, message }],
      };
    }
  }

  test(`index --server reports a partly heard recording with the local reason (${message === whisper ? "Whisper" : "short warning"})`, async (t) => {
    const folder = await tempDir("recordings");
    cleanupLast(t, folder);
    await writeFile(join(folder, "talk.wav"), spokenWav("copper lantern"));
    async function open() {
      const dir = await tempDir("recording-index");
      cleanupLast(t, dir);
      return LocalIndex.open({
        dir,
        fields: FOLDER_FIELDS,
        embedder: new ScriptedEmbedder(),
        transcriber: new Lossy(),
      });
    }
    const local = await open();
    t.after(() => local.close());
    const expected = await syncSource(local, folderSource(folder));
    assert.deepEqual(expected.unread, [
      { id: "talk.wav", code: "decode_failed", message: `${message}.` },
    ]);

    const served = await open();
    t.after(() => served.close());
    const server = await startServer({ indexes: [served], keys, host: "127.0.0.1" });
    t.after(() => server.close());
    const state = await tempDir("recording-state");
    cleanupLast(t, state);
    const variable = "GROVEINDEX_UNREAD_TEST_KEY";
    process.env[variable] = bearer;
    t.after(() => {
      delete process.env[variable];
    });
    let output = "";
    let error = "";
    const status = await main(
      [
        "index",
        folder,
        "--server",
        server.url,
        "--server-key-env",
        variable,
        "--state",
        state,
        "--json",
      ],
      { stdout: (s) => (output += s), stderr: (s) => (error += s) },
    );
    assert.equal(status, 0, error || output);
    const result = JSON.parse(output);
    assert.equal(result.written, 1);
    assert.deepEqual(result.unread, expected.unread);
  });
}
