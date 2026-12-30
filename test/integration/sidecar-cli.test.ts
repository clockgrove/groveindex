import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { stat, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import type { FindResult } from "../../src/contract/find.ts";
import type { SyncWritten } from "../../src/contract/sync.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

async function gidx<T>(...args: string[]): Promise<T> {
  const { stdout } = await promisify(execFile)(process.execPath, [
    join(import.meta.dirname, "../../src/cli.ts"),
    ...args,
    "--embedder",
    "scripted",
    "--json",
  ]);
  return JSON.parse(stdout);
}

const index = (folder: string) =>
  gidx<SyncWritten>("index", folder, "--state", join(folder, ".state"));
async function find(folder: string, ...filters: string[]) {
  const result = await gidx<FindResult>(
    "find",
    "light",
    "--state",
    join(folder, ".state"),
    "--folder",
    folder,
    ...filters.flatMap((f) => ["--where", f]),
  );
  return result.hits.map(({ id, fields }) => ({ id, fields }));
}

const builtIns = (name: string) => ({ folder: "", name, ext: "png", size: 5, media: "image" });

test("gidx filters typed sidecar fields and refreshes only the edited or deleted sidecar's file", async (t) => {
  const folder = await tempDir("sidecar");
  t.after(async () => {
    await cleanup(folder);
  });
  for (const name of ["a.png", "b.png", "c.png"]) await writeFile(join(folder, name), "light");
  const path = join(folder, ".a.png.public.json");
  const fields = { tempo: 120, tag: ["desk", "lamp"], available: false, colour: "red" };
  await writeFile(path, JSON.stringify(fields));
  await writeFile(join(folder, ".b.png.public.json"), JSON.stringify({ tempo: 80, tag: ["sun"] }));
  assert.equal((await index(folder)).written, 3);
  const expected = [{ id: "a.png", fields: { ...builtIns("a.png"), ...fields } }];
  assert.deepEqual(await find(folder, "tempo>=100"), expected);
  assert.deepEqual(await find(folder, "tag=lamp"), expected);
  assert.deepEqual(await find(folder, "available=false", "colour=red"), expected);

  const { mtime, atime } = await stat(path);
  await writeFile(path, JSON.stringify({ ...fields, tempo: 140 }));
  await utimes(path, atime, mtime);
  assert.equal((await index(folder)).written, 1);
  assert.deepEqual(await find(folder, "tempo=120"), []);
  assert.deepEqual(await find(folder, "tempo=140"), [
    { id: "a.png", fields: { ...expected[0]?.fields, tempo: 140 } },
  ]);

  await unlink(path);
  assert.equal((await index(folder)).written, 1);
  assert.deepEqual(await find(folder, "tag=lamp"), []);
  assert.deepEqual(await find(folder, "name=a.png"), [{ id: "a.png", fields: builtIns("a.png") }]);
});

test("gidx reports malformed JSON, invalid values and built-in clashes while indexing both files", async (t) => {
  const folder = await tempDir("sidecar-errors");
  t.after(async () => {
    await cleanup(folder);
  });
  for (const name of ["a.png", "b.png"]) await writeFile(join(folder, name), "light");
  await writeFile(join(folder, ".a.png.public.json"), "{");
  const clashes = { folder: "elsewhere", name: "other", ext: "mp3", size: 0, media: "video" };
  const invalid = { missing: null, mixed: ["lamp", 1], nested: { value: true } };
  await writeFile(
    join(folder, ".b.png.public.json"),
    JSON.stringify({ ...clashes, ...invalid, tempo: 120 }),
  );
  const result = await index(folder);
  assert.equal(result.written, 2);
  assert.deepEqual(result.leftOut, [
    { id: "a.png", reason: "invalid_json" },
    ...Object.keys(clashes).map((field) => ({ id: "b.png", field, reason: "reserved_field" })),
    ...Object.keys(invalid).map((field) => ({ id: "b.png", field, reason: "invalid_value" })),
  ]);
  assert.deepEqual(
    (await find(folder, "ext=png")).sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: "a.png", fields: builtIns("a.png") },
      { id: "b.png", fields: { ...builtIns("b.png"), tempo: 120 } },
    ],
  );
});

test("gidx filters mixed sidecar types alongside declared columns", async (t) => {
  const folder = await tempDir("sidecar-mixed");
  t.after(async () => {
    await cleanup(folder);
  });
  const mixed = { duration: "short", creator: ["Ana", "Sam"] };
  const declared = { duration: 120, creator: "Sam" };
  for (const [name, fields] of Object.entries({ "a.png": mixed, "b.png": declared })) {
    await writeFile(join(folder, name), "light");
    await writeFile(join(folder, `.${name}.public.json`), JSON.stringify(fields));
  }
  const result = await index(folder);
  assert.deepEqual(result.leftOut ?? [], []);
  const a = { id: "a.png", fields: { ...builtIns("a.png"), ...mixed } };
  const b = { id: "b.png", fields: { ...builtIns("b.png"), ...declared } };
  assert.deepEqual(await find(folder, "duration=short", "creator=Ana"), [a]);
  assert.deepEqual(await find(folder, "duration>=100"), [b]);
  assert.deepEqual(
    (await find(folder, "creator=Sam")).sort((x, y) => x.id.localeCompare(y.id)),
    [a, b],
  );
});
