import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { checkCanonical } from "../../src/canonical.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { canonicalizePut } from "../../src/push.ts";
import { ScriptedEmbedder, ScriptedTranscriber } from "../../src/scripted.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

it("keeps the same anchored image view in a pushed document regardless of case", async () => {
  const fixture = new URL("../fixtures/documents/report.canonical.json", import.meta.url);
  const report = checkCanonical("report", JSON.parse(await readFile(fixture, "utf8")));
  const images = async (mediaType: string) => {
    const document = { ...report, assets: report.assets.map((asset) => ({ ...asset, mediaType })) };
    const { loaded } = await canonicalizePut({ id: "report", document }, FOLDER_FIELDS);
    return loaded.views.filter((view) => view.kind === "image");
  };
  const expected = await images("image/png");
  assert.equal(expected.length, 1);
  assert.deepEqual(expected[0]?.anchor, { page: 2 });
  assert.deepEqual(await images("Image/PNG"), expected);
});

it("refuses an unnamed paid transcriber at job submission regardless of case", async (t) => {
  const dir = await tempDir("media-type");
  cleanupLast(t, dir);
  const transcriber = {
    ...new ScriptedTranscriber(),
    paid: true,
    transcribe: async () => assert.fail("unexpected transcription"),
  };
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: {},
    transcriber,
  });
  t.after(() => index.close());
  for (const mediaType of ["audio/wav", "Audio/WAV"]) {
    await assert.rejects(index.submit({ documents: { id: "talk", mediaType, bytes: "YQ==" } }), {
      code: "invalid_input",
      details: {
        reason: "transcriber_not_named",
        transcriber: transcriber.id,
        paid: true,
        leavesMachine: false,
      },
    });
  }
});

it("the shared media type reader ignores case, whitespace and parameters", async () => {
  const { bareMediaType, bodyKind } = await import("../../src/media-type.ts");
  assert.equal(bareMediaType(" Text/Plain ; charset=UTF-8"), "text/plain");
  assert.equal(bodyKind(" Image/PNG ; name=a"), "image");
  assert.equal(bodyKind(" Audio/WAV ; rate=8000"), "audio");
  assert.equal(bodyKind("image/unknown"), "text");
});
