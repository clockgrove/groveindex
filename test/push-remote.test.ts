import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { PutWritten } from "../src/contract/documents.ts";
import { syncSource } from "../src/sync-source.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS, folderSource } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { waitForJob } from "../src/portable.ts";
import { readPutFile } from "../src/index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { type RunningServer, startServer } from "../src/server.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const KEY = bearer;
const VARIABLE = "GROVEINDEX_PUSH_REMOTE_KEY";
process.env[VARIABLE] = KEY;

const code = (c: string, text?: string) => (e: unknown) => {
  assert.ok(e instanceof GroveIndexError, String(e));
  assert.equal(e.code, c);
  if (text !== undefined) assert.ok(e.message.includes(text), e.message);
  return true;
};

describe("put and remove over loopback HTTP", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: RunningServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) await l.close();
    await cleanup(...dirs);
  });

  async function open(bodyLimit?: number) {
    const dir = await tempDir("push-remote");
    dirs.push(dir);
    const local = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    locals.push(local);
    const server = await startServer({
      indexes: [local],
      keys,
      host: "127.0.0.1",
      ...(bodyLimit !== undefined && { bodyLimit }),
    });
    servers.push(server);
    const remote = await openIndex({ backend: "server", url: server.url, key: KEY });
    return { remote, server };
  }

  it("puts markdown, a batch and a caller-side file; finds them with provenance", async () => {
    const { remote } = await open();
    const files = await tempDir("push-remote-files");
    dirs.push(files);
    await writeFile(join(files, "harbour.png"), "fishing boats at the harbour");
    const client = { name: "agent", version: "1.2" };
    const one = await remote.put(
      {
        id: "a",
        markdown: "lantern glowing on a wooden porch",
        via: "fetch",
        sourceUri: "https://example.test/a",
        retrievedAt: "2026-01-01T00:00:00Z",
      },
      { client },
    );
    assert.deepEqual((one as PutWritten).writtenIds, ["a"]);
    const batch = await remote.put([
      { id: "b", markdown: "granite quarry above the valley" },
      { id: "c", file: join(files, "harbour.png"), mediaType: "image/png" },
    ]);
    assert.deepEqual((batch as PutWritten).writtenIds.sort(), ["b", "c"]);

    const hit = (await remote.find({ words: "lantern", limit: 5 })).hits.find((h) => h.id === "a");
    assert.equal(hit?.provenance.origin, "push");
    assert.equal(hit?.provenance.via, "fetch");
    assert.equal(hit?.provenance.sourceUri, "https://example.test/a");
    assert.equal(hit?.provenance.retrievedAt, "2026-01-01T00:00:00Z");
    assert.ok(hit?.provenance.pushedAt);
    assert.deepEqual(hit?.provenance.client, client);
    assert.ok((await remote.find({ words: "harbour", limit: 5 })).hits.some((h) => h.id === "c"));

    const same = await remote.put({ id: "b", markdown: "granite quarry above the valley" });
    assert.deepEqual((same as PutWritten).writtenIds, []);
    assert.deepEqual((same as PutWritten).unchangedIds, ["b"]);
    const changed = await remote.put({ id: "b", markdown: "basalt cliffs above the sea" });
    assert.deepEqual((changed as PutWritten).writtenIds, ["b"]);
    assert.ok((await remote.find({ words: "basalt", limit: 5 })).hits.some((h) => h.id === "b"));

    assert.equal((await remote.remove(["a", "nope"])).removed, 1);
    assert.ok(!(await remote.find({ words: "lantern", limit: 5 })).hits.some((h) => h.id === "a"));
  });

  it("checks text-labelled files through readPutFile and the Node client", async () => {
    const { remote } = await open();
    const dir = await tempDir("remote-rtf");
    dirs.push(dir);
    const file = join(dir, "note.txt");
    await writeFile(file, String.raw`{\rtf1\ansi is on the hinges}`);
    const doc = { file, mediaType: "text/plain" };
    await remote.put([await readPutFile({ id: "helper", ...doc }), { id: "client", ...doc }]);
    const { hits } = await remote.find({ words: "hinges" });
    assert.deepEqual(hits.map(({ id, text }) => [id, text]).sort(), [
      ["client", "is on the hinges"],
      ["helper", "is on the hinges"],
    ]);
  });

  it("reports a text file that cannot be converted in its job", async () => {
    const { remote } = await open();
    const dir = await tempDir("remote-job");
    dirs.push(dir);
    const documents = ["good", "bad"].map((id) => ({
      id,
      file: join(dir, id + ".txt"),
      mediaType: "text/plain",
    }));
    await writeFile(documents[0]!.file, "brass hinges");
    await writeFile(documents[1]!.file, Buffer.alloc(12));
    const { job } = await remote.submit({ documents });
    const done = await waitForJob(remote, job);
    assert.deepEqual([done.total, done.committed, done.failed], [2, 1, 1]);
    assert.deepEqual(
      done.errors.map(({ id, error }) => [id, error.code]),
      [["bad", "unsupported_media"]],
    );
    assert.equal((await remote.find({ words: "hinges" })).hits[0]?.id, "good");
  });

  it("patches and removes over HTTP and refuses ambiguous selectors", async () => {
    const { remote, server } = await open();
    await remote.put([
      { id: "a", markdown: "one" },
      { id: "b", markdown: "two" },
    ]);
    assert.deepEqual(await remote.patch("a", { folder: "draft" }), { patched: 1, queued: 0 });
    const filter = [{ field: "folder", op: "=" as const, value: "draft" }];
    assert.deepEqual(await remote.patch({ filter }, { name: "changed" }), {
      patched: 1,
      queued: 0,
    });
    assert.equal((await remote.get({ id: "a" }))?.fields.name, "changed");
    for (const op of ["patch", "remove"]) {
      const response = await fetch(server.url + "/v1/collections/default/" + op, {
        method: "POST",
        headers: { authorization: "Bearer " + KEY },
        body: JSON.stringify({
          ids: ["b"],
          filter,
          ...(op === "patch" && { fields: { folder: "draft" } }),
        }),
      });
      assert.equal(response.status, 400);
      const body = (await response.json()) as { error: { code: string } };
      assert.equal(body.error.code, "invalid_input");
    }
    assert.equal((await remote.remove({ filter })).removed, 1);
    assert.deepEqual(
      (await remote.list()).documents.map((doc) => doc.id),
      ["b"],
    );
  });

  it("carries the refusal of a document across the wire", async () => {
    const { remote } = await open();
    await assert.rejects(
      remote.put({ id: "x", document: {} as never }),
      code("invalid_input", 'Document "x" is not a canonical document'),
    );
  });

  it("refuses a request that names a file", async () => {
    const { server } = await open();
    const response = await fetch(`${server.url}/v1/collections/default/put`, {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ documents: [{ id: "f", file: "/etc/hostname" }] }),
    });
    assert.equal(response.status, 400);
    const body = (await response.json()) as { error: { code: string; details: { id: string } } };
    assert.equal(body.error.code, "invalid_input");
    assert.equal(body.error.details.id, "f");
  });

  it("refuses a body over the server's limit, naming it", async () => {
    const { remote } = await open(2048);
    await assert.rejects(
      remote.put({ id: "big", markdown: "word ".repeat(2000) }),
      code("payload_too_large", "2048"),
    );
  });

  it("keeps a folder's documents apart from pushed ones", async () => {
    const { remote } = await open();
    const root = await tempDir("push-remote-folder");
    dirs.push(root);
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "kept.md"), "folder kept words");
    const folder = folderSource(root);
    await syncSource(remote, folder);
    const folderId = (await remote.find({ words: "folder", limit: 5 })).hits[0]?.id as string;
    assert.ok(folderId);
    await remote.put({ id: "pushed", markdown: "lantern porch" });
    await syncSource(remote, folder);
    assert.ok(
      (await remote.find({ words: "lantern", limit: 5 })).hits.some((h) => h.id === "pushed"),
    );
    await assert.rejects(remote.put({ id: folderId, markdown: "mine" }), code("conflict"));
  });
});
