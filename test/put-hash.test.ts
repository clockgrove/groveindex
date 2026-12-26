import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import type { PutWritten } from "../src/contract/documents.ts";
import { GroveIndexClient } from "../src/client.ts";
import { startServer } from "../src/server.ts";
import { sha256Hex } from "../src/source.ts";
import { operationPath } from "../src/wire.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

it("HTTP put verifies a folder view by hash and indexes the same document as inline bytes", async (t) => {
  const root = await tempDir("put-hash");
  const server = await startServer({
    store: { dir: join(root, "index") },
    keys,
    embedder: "scripted",
    blobSource: { uri: root },
  });
  t.after(async () => {
    await server.close();
    await cleanup(root);
  });
  const put = (documents: unknown) =>
    fetch(server.url + operationPath("default", "put"), {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ documents }),
    });
  const bytes = Buffer.from("red lantern on a porch");
  const media = { id: "lantern", mediaType: "image/png" };
  const inline = { ...media, bytes: bytes.toString("base64") };
  const view = { ...media, view: "", sha256: sha256Hex(bytes) };
  const file = join(root, "sha256", view.sha256);
  await mkdir(join(root, "sha256"));
  assert.equal((await put({ ...view, ...inline })).status, 400);
  assert.equal((await put({ ...view, view: "other" })).status, 400);
  const missing = await put(view);
  assert.equal(missing.status, 422);
  assert.equal(
    ((await missing.json()) as { error: { code: string } }).error.code,
    "hash_unresolvable",
  );
  await writeFile(file, "wrong");
  const mismatch = await put(view);
  assert.equal(mismatch.status, 500);
  assert.equal(
    ((await mismatch.json()) as { error: { code: string } }).error.code,
    "hash_mismatch",
  );
  await writeFile(file, bytes);
  // A put is written whole or not at all.
  const other = { ...media, id: "other", view: "", sha256: sha256Hex("none") };
  assert.equal((await put([view, other])).status, 422);
  const success = await put([view]);
  assert.equal(success.status, 200);
  assert.deepEqual(((await success.json()) as PutWritten).writtenIds, ["lantern"]);
  assert.deepEqual(((await (await put(inline)).json()) as PutWritten).unchangedIds, ["lantern"]);
});

it("HTTP put detects RTF by hash and preserves the same bytes as inline text", async (t) => {
  const root = await tempDir("put-rtf-hash");
  const server = await startServer({
    store: { dir: join(root, "index") },
    keys,
    embedder: "scripted",
    blobSource: { uri: root },
  });
  t.after(async () => {
    await server.close();
    await cleanup(root);
  });
  const client = new GroveIndexClient({ url: server.url, key: bearer });
  const text = String.raw`{\rtf1\ansi is on the hinges}`;
  const bytes = Buffer.from(text);
  const sha256 = sha256Hex(bytes);
  await mkdir(join(root, "sha256"));
  await writeFile(join(root, "sha256", sha256), bytes);
  const mediaType = "text/plain";
  await client.put([
    { id: "blob", sha256, mediaType },
    { id: "inline", bytes: bytes.toString("base64"), mediaType },
  ]);
  const { hits } = await client.find({ words: "hinges" });
  assert.deepEqual(hits.map(({ id, text }) => [id, text]).sort(), [
    ["blob", "is on the hinges"],
    ["inline", text],
  ]);
});
