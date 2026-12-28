import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import type { SyncResult, SyncView } from "../src/contract/sync.ts";
import { LocalIndex } from "../src/local.ts";
import { settled } from "../src/portable.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../src/scripted.ts";
import { startServer } from "../src/server.ts";
import { sha256Hex } from "../src/source.ts";
import { operationPath } from "../src/wire.ts";
import { spokenWav } from "./helpers/wav.ts";
import { bearer, keys } from "./helpers/access.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

for (const inline of [false, true]) {
  it(`accepts held image, audio and video ${inline ? "with bytes" : "by hash"} from an empty blob source`, async (t) => {
    const root = await tempDir("held-views");
    await mkdir(join(root, "sha256"));
    const index = await LocalIndex.open({
      dir: join(root, "index"),
      collection: "c",
      embedder: new ScriptedEmbedder(64, { inputs: ["image", "text", "video"] }),
      spaces: [new ScriptedAudioEmbedder(64)],
      fields: {},
    });
    const server = await startServer({
      indexes: [index],
      keys,
      host: "127.0.0.1",
      blobSource: { uri: root },
    });
    t.after(async () => {
      await server.close();
      await index.close();
      await cleanup(root);
    });

    const payload = {
      image: Buffer.from("photo"),
      audio: Buffer.from(spokenWav("voice")),
      video: Buffer.from("clip"),
    };
    const views = (["image", "audio", "video"] as const).map((kind) => ({
      view: kind,
      kind,
      sha256: sha256Hex(payload[kind]),
    }));
    const bytes = (kind: keyof typeof payload) => ({ [kind]: payload[kind].toString("base64") });
    async function sync(id: string, views: SyncView[]) {
      const document = {
        id,
        uri: `doc://${id}`,
        version: "1",
        content: { sha256: sha256Hex(id), views },
      };
      const response = await fetch(server.url + operationPath("c", "sync"), {
        method: "POST",
        headers: { authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ documents: [document] }),
      });
      const result = (await response.json()) as SyncResult;
      assert.equal(response.status, 202, JSON.stringify(result));
      assert.ok("job" in result);
      const done = await settled(() => index.job(result.job));
      assert.equal(done.outcome, "committed", JSON.stringify(done.errors));
      assert.equal(done.committed, 1);
      return [done.embeddedImages, done.embeddedAudio, done.embeddedVideo];
    }

    const types = { image: "image/png", audio: "audio/wav", video: "video/mp4" };
    const first = views.map((v) => ({ ...v, ...bytes(v.kind) }));
    assert.deepEqual(await sync("first", first), [1, 1, 1]);
    const second = views.map((v) => ({
      ...v,
      mediaType: types[v.kind],
      ...(inline && bytes(v.kind)),
    }));
    assert.deepEqual(await sync("second", second), [0, 0, 0]);
    if (inline) {
      const video = Buffer.from("another clip");
      const fresh: SyncView = {
        view: "video",
        kind: "video",
        mediaType: types.video,
        sha256: sha256Hex(video),
        video: video.toString("base64"),
      };
      assert.deepEqual(await sync("fresh", [fresh]), [0, 0, 1]);
    }
  });
}
