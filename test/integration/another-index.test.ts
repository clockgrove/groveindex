import assert from "node:assert/strict";
import { cp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexClient } from "../../src/client.ts";
import { Ledger } from "../../src/ledger.ts";
import { bearer } from "../helpers/access.ts";
import { noBucket } from "../helpers/bucket.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { ids, note, place } from "../helpers/saved-in-copy.ts";
import { serveProcess } from "../helpers/serve.ts";

const isTable = (name: string) => name.includes(".lance");
const timeout = 600_000;

test("a start never replaces a folder's index with another one", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { serve, current } = await place(t);
  /** The folder's documents, as a server without a copy answers them. */
  const onDisk = async (dir: string) => {
    const server = await serveProcess(t, ["--index", dir], {});
    const held = await ids(new GroveIndexClient({ url: server.url, key: bearer }));
    server.child.kill("SIGTERM");
    await server.closed;
    return held;
  };
  /** The folder as a first publish leaves it that was killed before its swap landed. */
  const killed = (dir: string) => {
    const ledger = new Ledger(dir);
    ledger.mark("index", "its own");
    ledger.mark("sending", "never landed");
    ledger.close();
  };

  const other = await serve();
  await other.client.put(note("other"));
  await other.stop();

  // Its documents were answered without a copy, and another index took the place meanwhile.
  const dir = await tempDir("saved-in-copy");
  cleanupLast(t, dir);
  const alone = await serveProcess(t, ["--index", dir], {});
  await new GroveIndexClient({ url: alone.url, key: bearer }).put(note("own"));
  alone.child.kill("SIGTERM");
  await alone.closed;
  killed(dir);
  const before = await current();
  await assert.rejects(serve([], dir), /another index.*a prefix that holds nothing/);
  assert.deepEqual(await current(), before);
  assert.deepEqual(await onDisk(dir), ["own"]);

  // One that has published to another place is not replaced either.
  const elsewhere = await serve([], dir, "copy-2");
  await elsewhere.client.put(note("more"));
  elsewhere.child.kill("SIGKILL");
  await elsewhere.closed;
  await assert.rejects(serve([], dir), /another index.*the place it had before/);
  assert.deepEqual(await current(), before);
  assert.deepEqual(await onDisk(dir), ["more", "own"]);

  // No server follows a copy in a folder with tables and no ledger, as earlier versions wrote it.
  const old = await tempDir("saved-in-copy");
  cleanupLast(t, old);
  await cp(dir, old, { recursive: true });
  for (const name of await readdir(old))
    if (!name.endsWith(".lance")) await rm(join(old, name), { recursive: true });
  const files = await readdir(old, { recursive: true });
  await assert.rejects(serve(["--follow"], old), /holds an index of its own/);
  await assert.rejects(serve(["--take-over"], old), /another index/);
  await assert.rejects(serve([], old), /another index/);
  assert.deepEqual((await readdir(old, { recursive: true })).filter(isTable), files);
  assert.deepEqual(await current(), before);

  // One with nothing in it does take the other index over.
  const empty = await tempDir("saved-in-copy");
  cleanupLast(t, empty);
  killed(empty);
  const taken = await serve([], empty);
  assert.deepEqual(await ids(taken.client), ["other"]);
  await taken.stop();

  // Killed after its first publish landed and before the folder knew: the copy is its own.
  const ledger = new Ledger(dir);
  ledger.mark("sending", ledger.marks().landed);
  ledger.mark("landed", undefined);
  ledger.close();
  const again = await serve([], dir, "copy-2");
  assert.deepEqual(await ids(again.client), ["more", "own"]);
  await again.stop();
});

test("a copy that needs what this version does not know of is refused, and left as it is", {
  timeout,
  skip: noBucket,
}, async (t) => {
  const { s3, serve, current } = await place(t);
  const server = await serve();
  await server.client.put(note("a"));
  await server.stop();
  const newer = { ...(await current())!, needs: ["another rule"] };
  const at = `${s3.url}/copy/current`;
  assert.equal((await fetch(at, { method: "PUT", body: JSON.stringify(newer) })).status, 200);
  // On an empty folder, on the folder that wrote it, and beside its writer.
  for (const [flags, dir] of [[[]], [[], server.dir], [["--follow"]]] as [string[], string?][])
    await assert.rejects(serve(flags, dir), /needs another rule/);
  assert.deepEqual(await current(), newer);
});
