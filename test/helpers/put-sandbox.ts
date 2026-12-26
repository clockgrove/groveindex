import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { openIndex, readPutFile, waitForJob } from "../../src/index.ts";
import { startServer } from "../../src/server.ts";
import { sha256Hex } from "../../src/source.ts";
import { bearer, keys } from "./access.ts";
import { cleanup, tempDir } from "./fixture.ts";

async function open(t: TestContext) {
  const dir = await tempDir("put-sandbox");
  const server = await startServer({
    store: { dir: join(dir, "index") },
    keys,
    embedder: "scripted",
    blobSource: { uri: dir },
  });
  t.after(async () => {
    await server.close();
    await cleanup(dir);
  });
  const remote = await openIndex({ backend: "server", url: server.url, key: bearer });
  return { remote, dir, url: server.url };
}

const refused = (id: string) => ({
  code: "decode_failed",
  message: new RegExp(`^Document "${id}": Parser sandbox:`),
});

/** The sandbox CI job requires conversion. Restricted hosts must refuse the same bytes. */
export function testSandboxPuts(available: boolean) {
  it("checks text-labelled files through readPutFile and the Node client", async (t) => {
    const { remote, dir } = await open(t);
    const file = join(dir, "note.txt");
    await writeFile(file, String.raw`{\rtf1\ansi is on the hinges}`);
    const doc = { file, mediaType: "text/plain" };
    const helper = await readPutFile({ id: "helper", ...doc });
    assert.equal(helper.mediaType, "application/rtf");
    const put = remote.put([helper, { id: "client", ...doc }]);
    if (!available) return assert.rejects(put, refused("helper"));
    await put;
    const { hits } = await remote.find({ words: "hinges" });
    assert.deepEqual(hits.map(({ id, text }) => [id, text]).sort(), [
      ["client", "is on the hinges"],
      ["helper", "is on the hinges"],
    ]);
  });

  it("reports a text file that cannot be converted in its job", async (t) => {
    const { remote, dir } = await open(t);
    const documents = ["good", "bad"].map((id) => ({
      id,
      file: join(dir, id + ".txt"),
      mediaType: "text/plain",
    }));
    await writeFile(documents[0]!.file, "brass hinges");
    await writeFile(documents[1]!.file, Buffer.alloc(12));
    const { job } = await remote.submit({ documents });
    const done = await waitForJob(remote, job);
    if (!available) {
      assert.deepEqual([done.total, done.committed, done.failed], [2, 0, 2]);
      assert.deepEqual(done.errors.map(({ id }) => id).sort(), ["bad", "good"]);
      for (const { error } of done.errors) {
        assert.equal(error.code, "decode_failed");
        assert.equal(error.message, "The document could not be indexed (decode_failed).");
      }
      return;
    }
    assert.deepEqual([done.total, done.committed, done.failed], [2, 1, 1]);
    assert.deepEqual(
      done.errors.map(({ id, error }) => [id, error.code]),
      [["bad", "unsupported_media"]],
    );
    assert.equal((await remote.find({ words: "hinges" })).hits[0]?.id, "good");
  });

  it("HTTP put detects RTF by hash and preserves the same bytes as inline text", async (t) => {
    const { url, dir: root } = await open(t);
    const remote = new GroveIndexClient({ url, key: bearer });
    const text = String.raw`{\rtf1\ansi is on the hinges}`;
    const bytes = Buffer.from(text);
    const sha256 = sha256Hex(bytes);
    await mkdir(join(root, "sha256"));
    await writeFile(join(root, "sha256", sha256), bytes);
    const mediaType = "text/plain";
    const put = remote.put([
      { id: "blob", sha256, mediaType },
      { id: "inline", bytes: bytes.toString("base64"), mediaType },
    ]);
    if (!available) return assert.rejects(put, refused("blob"));
    await put;
    const { hits } = await remote.find({ words: "hinges" });
    assert.deepEqual(hits.map(({ id, text }) => [id, text]).sort(), [
      ["blob", "is on the hinges"],
      ["inline", text],
    ]);
  });
}
