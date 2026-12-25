import assert from "node:assert/strict";
import { link, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexClient } from "../src/client.ts";
import { folderBytes } from "../src/durable.ts";
import type { GroveIndexError } from "../src/errors.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { bearer, configFile } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { serveEnv } from "./helpers/serve.ts";

const MIB = 2 ** 20;

test("a server's index folder stays within its disk limit: saves are refused, searches and removals go on", {
  timeout: 120_000,
}, async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  const env = {
    GROVEINDEX_CONFIG: await configFile(),
    GROVEINDEX_INDEX: dir,
    GROVEINDEX_EMBEDDER: "scripted",
    GROVEINDEX_PORT: "0",
  };
  const limit = 8 * MIB;
  const server = await serveEnv(t, { ...env, GROVEINDEX_DISK_LIMIT: String(limit) });
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  const note = (i: number) => ({
    id: `note-${i}`,
    markdown: `note ${i} about a lantern ${`${i} `.repeat(100_000)}`,
  });
  let refused: GroveIndexError | undefined;
  let saved = 0;
  for (; !refused && saved < 50; saved++)
    await client.put(note(saved)).catch((error) => {
      refused = error;
      saved--;
    });
  assert.equal(refused?.code, "disk_full");
  assert.match(refused!.message, /disk limit/);
  const { limitBytes, freeBytes, neededBytes } = refused!.details as Record<string, number>;
  assert.equal(limitBytes, limit);
  assert.ok(freeBytes! < neededBytes!);
  assert.ok(saved > 0 && (await folderBytes(dir)) <= limit);
  const found = async (by: GroveIndexClient) =>
    (await by.find({ words: "lantern", limit: 100 })).hits.length;
  assert.equal(await found(client), saved);
  assert.equal((await client.remove(["note-0"])).removed, 1);
  assert.equal(await found(client), saved - 1);
  server.child.kill("SIGTERM");
  await server.closed;

  // By default the folder may take what the disk has.
  const next = await serveEnv(t, env);
  const free = new GroveIndexClient({ url: next.url, key: bearer, retries: 0 });
  await free.put(note(saved));
  assert.equal(await found(free), saved);
});

test("a disk limit is a positive whole number of bytes", async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  for (const diskLimit of [0, -1, 1.5, Number.NaN])
    await assert.rejects(
      openIndex({
        backend: "local",
        dir,
        store: { dir, diskLimit },
        embedder: new ScriptedEmbedder(),
        fields: {},
      }),
      { code: "invalid_input" },
    );
});

test("a file with two names in a folder counts once", async (t) => {
  const dir = await tempDir("disk-limit");
  cleanupLast(t, dir);
  await mkdir(join(dir, "publishing"));
  await writeFile(join(dir, "a"), Buffer.alloc(1000));
  await writeFile(join(dir, "b"), Buffer.alloc(10));
  await link(join(dir, "a"), join(dir, "publishing", "a"));
  assert.equal(await folderBytes(dir), 1010);
});
