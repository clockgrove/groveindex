import assert from "node:assert/strict";
import { mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, it } from "node:test";
import { closeIndex, indexFolder, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const made: string[] = [];
after(() => Promise.all(made.map((dir) => cleanup(dir))));

async function indexed(files: Record<string, string>, index?: string) {
  const folder = await tempDir("folder-freshness");
  const state = await tempDir("folder-freshness-state");
  made.push(folder, state);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(folder, path, ".."), { recursive: true });
    await writeFile(join(folder, path), text);
  }
  const open = (from = folder) =>
    openSurfaceIndex({ folder: from, embedder: "scripted", ...(index && { index }) });
  const sync = async () => {
    const opened = await open();
    await indexFolder(opened, folder, { state });
    await closeIndex(opened);
  };
  /** `fresh` as find and as status report it, which must agree. */
  const fresh = async (from?: string) => {
    const opened = await open(from);
    const found = await opened.find({ words: "granite" });
    assert.equal((await opened.status()).fresh, found.fresh);
    await closeIndex(opened);
    return found.fresh;
  };
  /** A document handed over, and taken back: neither is the folder's. */
  const pushed = async () => {
    const opened = await open();
    await opened.put({ id: "notes/1", markdown: "a granite note" });
    await opened.remove("notes/1");
    await opened.put({ id: "notes/2", markdown: "another granite note" });
    await closeIndex(opened);
  };
  return { folder, sync, fresh, pushed };
}

const FILES = { "a.md": "a granite bridge", "sub/b.md": "a brick bridge", "c.md": "a rope" };

const CHANGES: Record<string, (folder: string) => Promise<void>> = {
  "a deleted file": (f) => rm(join(f, "sub/b.md")),
  "a deleted folder": (f) => rm(join(f, "sub"), { recursive: true }),
  "every file deleted": async (f) => {
    for (const path of Object.keys(FILES)) await rm(join(f, path));
  },
  "an edited file": (f) => writeFile(join(f, "a.md"), "a granite tower, rebuilt"),
  "an edit that keeps the size": async (f) => {
    await writeFile(join(f, "a.md"), "a granite tunnel");
    await utimes(join(f, "a.md"), 1_700_000_000, 1_700_000_000);
  },
  "a new file": (f) => writeFile(join(f, "sub/new.md"), "a new bridge"),
  "a new sidecar": (f) => writeFile(join(f, ".a.md.public.json"), '{"tag":"stone"}'),
};

for (const [name, change] of Object.entries(CHANGES)) {
  it(`${name} makes the index stale until the next sync`, async () => {
    const { folder, sync, fresh } = await indexed(FILES);
    assert.equal(await fresh(), false, "never built");
    await sync();
    assert.equal(await fresh(), true);
    await change(folder);
    assert.equal(await fresh(), false);
    await sync();
    assert.equal(await fresh(), true);
  });
}

it("a changed or removed sidecar makes the index stale", async () => {
  const { folder, sync, fresh } = await indexed({ ...FILES, ".a.md.public.json": '{"tag":"a"}' });
  await sync();
  assert.equal(await fresh(), true);
  await writeFile(join(folder, ".a.md.public.json"), '{"tag":"b"}');
  assert.equal(await fresh(), false);
  await sync();
  await rm(join(folder, ".a.md.public.json"));
  assert.equal(await fresh(), false);
});

it("files a sync leaves out do not make the index stale", async () => {
  const { folder, sync, fresh } = await indexed({
    ...FILES,
    "big.bin": `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 12345\n`,
  });
  await sync();
  await writeFile(join(folder, ".hidden"), "ignored");
  assert.equal(await fresh(), true);
});

it("an index named by its own folder is not compared with an unrelated one", async () => {
  const index = await tempDir("folder-freshness-index");
  const other = await tempDir("folder-freshness-other");
  made.push(index, other);
  await writeFile(join(other, "unrelated.md"), "elsewhere");
  const { folder, sync, fresh } = await indexed(FILES, index);
  await sync();
  assert.equal(await fresh(other), true);
  await rm(join(folder, "a.md"));
  assert.equal(await fresh(), false);
});

it("a document put or removed leaves an unchanged folder's index fresh", async () => {
  const { sync, fresh, pushed } = await indexed(FILES);
  await sync();
  await pushed();
  assert.equal(await fresh(), true);
});
