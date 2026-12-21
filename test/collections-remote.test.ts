import { bearer, keys } from "./helpers/access.ts";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { listCollections } from "../src/collections.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { RemoteIndex } from "../src/remote-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { type GroveIndexServer, startServer } from "../src/server.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const KEY = bearer;
const VARIABLE = "GROVEINDEX_COLLECTIONS_REMOTE_KEY";
const WRONG = "GROVEINDEX_COLLECTIONS_REMOTE_WRONG";
process.env[VARIABLE] = KEY;
process.env[WRONG] = "not-the-key";

describe("listing collections over loopback HTTP", () => {
  const dirs: string[] = [];
  const locals: LocalIndex[] = [];
  const servers: GroveIndexServer[] = [];
  after(async () => {
    for (const s of servers) await s.close();
    for (const l of locals) l.close();
    await cleanup(...dirs);
  });

  const local = async (dir: string, collection: string) => {
    const index = await LocalIndex.open({
      dir,
      collection,
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
    });
    locals.push(index);
    return index;
  };
  const serve = async (...indexes: LocalIndex[]) => {
    const server = await startServer({ indexes, keys, host: "127.0.0.1" });
    servers.push(server);
    return server;
  };

  it("answers the store's listing, every collection though only one is served", async () => {
    const dir = await tempDir("collections-remote");
    dirs.push(dir);
    const notes = await local(dir, "notes");
    const logs = await local(dir, "logs");
    await notes.put([
      { id: "a", markdown: "lantern on a porch" },
      { id: "b", markdown: "granite quarry" },
    ]);
    await logs.put({ id: "c", markdown: "harbour at dawn" });

    const server = await serve(notes);
    const remote = await RemoteIndex.open({ url: server.url, keyVariable: VARIABLE });
    const listed = await remote.collections();
    assert.deepEqual(listed, await listCollections({ dir }));
    assert.deepEqual(listed, await notes.collections());
    assert.deepEqual(
      listed.map((c) => [c.name, c.documents]),
      [
        ["logs", 1],
        ["notes", 2],
      ],
    );
  });

  it("filters the shared store listing by returned collection name", async () => {
    const dir = await tempDir("collections-remote-scoped");
    dirs.push(dir);
    const notes = await local(dir, "notes");
    const logs = await local(dir, "logs");
    await notes.put({ id: "a", markdown: "lantern" });
    await logs.put({ id: "b", markdown: "harbour" });
    const server = await startServer({
      indexes: [notes],
      keys: keys.map((key) => ({ ...key, collections: ["logs"] })),
    });
    servers.push(server);
    const remote = await RemoteIndex.open({ url: server.url, keyVariable: VARIABLE });
    assert.deepEqual(
      await remote.collections(),
      (await logs.collections()).filter((c) => c.name === "logs"),
    );
  });

  it("lists nothing for an empty store", async () => {
    const dir = await tempDir("collections-remote-empty");
    dirs.push(dir);
    const server = await serve(await local(dir, "default"));
    const remote = await RemoteIndex.open({ url: server.url, keyVariable: VARIABLE });
    assert.deepEqual(await remote.collections(), []);
  });

  it("refuses a wrong key", async () => {
    const dir = await tempDir("collections-remote-key");
    dirs.push(dir);
    const server = await serve(await local(dir, "default"));
    const remote = await RemoteIndex.open({ url: server.url, keyVariable: WRONG });
    await assert.rejects(remote.collections(), (e: unknown) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "unauthorized");
      return true;
    });
  });
});
