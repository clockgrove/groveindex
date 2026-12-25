import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
import type { Current } from "../src/bucket-copy.ts";
import { Follower } from "../src/folder-copy.ts";
import type { LanceStore } from "../src/lance-store.ts";
import { Ledger } from "../src/ledger.ts";
import type { LocalIndex } from "../src/local.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { noBucket, throughBucket } from "./helpers/bucket.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";
import { until } from "./helpers/until.ts";

const WORD = "zebrafishpassphrase";

/** The files of a folder that hold the word, as it is or in base64. */
async function holding(dir: string): Promise<string[]> {
  const forms = [0, 1, 2].map((skip) => {
    const whole = Buffer.from(WORD).subarray(skip);
    return whole.subarray(0, whole.length - (whole.length % 3)).toString("base64");
  });
  const found: string[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || /\.lock(-journal)?$/.test(entry.name)) continue;
    const path = join(entry.parentPath, entry.name);
    // The ledger's files are read by another process: closing one here would drop its locks.
    const bytes = entry.name.startsWith("ledger.db")
      ? spawnSync("cat", [path], { maxBuffer: 1 << 30 }).stdout
      : await readFile(path);
    if ([WORD, ...forms].some((form) => bytes.includes(form))) found.push(path);
  }
  return found;
}

test("a server that took the copy over says a removal is complete only once no file it kept as a follower holds the document", {
  timeout: 300_000,
  skip: noBucket,
}, async (t) => {
  const s3 = await throughBucket(t);
  const copy = {
    uri: `${s3.root}/copy`,
    options: { endpoint: s3.endpoint },
    credentialsEnv: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
    env: { KEY: s3.credentials.accessKeyId, SECRET: s3.credentials.secretAccessKey },
  };
  const open = async (dir: string, how: { copy?: typeof copy; readOnly?: true }) =>
    (await openIndex({
      backend: "local",
      dir,
      store: { dir, ...(how.copy && { copy: how.copy }) },
      collection: "notes",
      embedder: new ScriptedEmbedder(),
      fields: {},
      ...(how.readOnly && { readOnly: true }),
    })) as LocalIndex;
  const found = async (index: LocalIndex) =>
    (await index.find({ words: "bridges", limit: 50 })).hits.length;
  const [old, dir] = [await tempDir("takeover-erase"), await tempDir("takeover-erase")];
  cleanupLast(t, old);
  cleanupLast(t, dir);
  const notes = Array.from({ length: 30 }, (_, i) => ({
    id: `note-${i}`,
    markdown: `an ordinary note ${i} about bridges`,
  }));

  const writer = await open(old, { copy });
  t.after(() => writer.close());
  const published = () => (writer as unknown as { store: LanceStore }).store.copy!.reach(true);
  await writer.put([...notes, { id: "secret", markdown: `${WORD} about bridges` }]);
  assert.ok(await published());

  let next: LocalIndex | undefined;
  const follower = await Follower.start(
    dir,
    copy,
    () => {},
    () => next?.reopen(),
  );
  t.after(() => follower.close());
  next = await open(dir, { readOnly: true });
  const following = next;
  t.after(() => following.close());
  assert.ok((await holding(dir)).length > 0);

  // The removal is complete on the writer, and the follower shows the index without the document.
  await writer.remove(["secret"]);
  for (let looks = 0; !(await writer.finishRemoval({ now: true })).complete; looks++)
    assert.ok(looks < 5, "the removal completes");
  assert.ok(await published());
  assert.deepEqual(await holding(old), []);
  const { tables } = (await (await fetch(`${s3.url}/copy/current`)).json()) as Current;
  await until(async () => isDeepStrictEqual(follower.applied.record.tables, tables));
  assert.equal(await found(following), notes.length);
  assert.ok((await holding(dir)).length > 0, "it keeps the replaced files for its searches");
  await writer.close();

  await follower.takeOver();
  await following.becomeWriter(copy);
  assert.ok((await holding(dir)).length > 0, "searches may still read them");
  // It cannot tell when the document was removed, so it names no time.
  assert.deepEqual((await following.status()).removal, { complete: false });
  assert.equal((await following.finishRemoval()).complete, false);
  await following.close();

  // Also after a restart, and for as long as a search can read them.
  const again = await open(dir, { copy });
  t.after(() => again.close());
  assert.equal((await again.finishRemoval()).complete, false);
  assert.ok((await holding(dir)).length > 0);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 121_000 });
  assert.deepEqual(await again.finishRemoval(), { complete: true });
  assert.deepEqual(await holding(dir), []);
  assert.equal(await found(again), notes.length);
  await again.put({ id: "later", markdown: "one more note about bridges" });
  assert.equal(await found(again), notes.length + 1);
});

test("the files of a table that is dropped leave the list of those to delete later", async (t) => {
  const dir = await tempDir("takeover-erase");
  cleanupLast(t, dir);
  const ledger = new Ledger(dir);
  t.after(() => ledger.close());
  const db = new DatabaseSync(join(dir, "ledger.db"));
  // A new table of the name `a` can have a version of this name, which must stay.
  for (const path of ["a.lance/_versions/1.manifest", "a_b.lance/data/1.lance"])
    db.prepare("INSERT INTO kept VALUES (?, 1)").run(path);
  db.close();
  ledger.dropped(["a"]);
  assert.deepEqual(ledger.kept(), ["a_b.lance/data/1.lance"]);
  assert.equal(ledger.keeps(1), false);
  ledger.unkept(ledger.kept());
  assert.equal(ledger.keeps(), false);
});
