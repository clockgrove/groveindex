import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import type { SyncResult, SyncView } from "../../src/contract/sync.ts";
import { LocalIndex } from "../../src/local.ts";
import { settled } from "../../src/portable.ts";
import { ScriptedAudioEmbedder, ScriptedEmbedder } from "../../src/scripted.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex } from "../../src/source.ts";
import { operationPath } from "../../src/wire.ts";
import { bearer, keys } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const fixture = (name: string) =>
  readFile(new URL(`../fixtures/hosted/cloudflare-recorded/${name}`, import.meta.url));

for (const mode of ["by hash", "with bytes"]) {
  it(`accepts held image, audio and video ${mode} when the blob source is empty`, async (t) => {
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
      image: await fixture("img.png"),
      audio: await fixture("tone.wav"),
      video: await fixture("clip.mp4"),
    };
    const views = (["image", "audio", "video"] as const).map((kind) => ({
      view: kind,
      kind,
      sha256: sha256Hex(payload[kind]),
    }));
    const bytes = (kind: keyof typeof payload) => ({ [kind]: payload[kind].toString("base64") });
    const checks = t.mock.method(index, "heldViews");
    const first = { id: "first", uri: "doc://first", version: "1" };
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
        body: JSON.stringify({ documents: id === first.id ? [document] : [first, document] }),
      });
      const result = (await response.json()) as SyncResult;
      assert.equal(response.status, 202, JSON.stringify(result));
      assert.ok("job" in result);
      const done = await settled(() => index.job(result.job));
      assert.equal(done.outcome, "committed", JSON.stringify(done.errors));
      assert.equal(done.committed, 1);
      assert.equal(done.removed, 0);
      return [done.embeddedImages, done.embeddedAudio, done.embeddedVideo];
    }

    const types = { image: "image/png", audio: "audio/wav", video: "video/mp4" };
    const seed = views.map((v) => ({ ...v, ...bytes(v.kind) }));
    assert.deepEqual(await sync(first.id, seed), [1, 1, 1]);
    const second = views.map((v) => ({
      ...v,
      mediaType: types[v.kind],
      ...(mode === "with bytes" && bytes(v.kind)),
    }));
    assert.deepEqual(await sync("second", second), [0, 0, 0]);
    assert.deepEqual(
      checks.mock.calls.map(({ arguments: [request] }) => request),
      mode === "by hash" ? views.map(({ kind, sha256 }) => ({ kind, views: [sha256] })) : [],
    );
  });
}
