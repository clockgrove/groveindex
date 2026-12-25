import assert from "node:assert/strict";
import { test } from "node:test";
import { FolderCopy } from "../src/folder-copy.ts";
import { copiedFolder } from "./helpers/copied-folder.ts";

test("a save is confirmed once the copy has it, and does not wait for the deletes after it", async (t) => {
  const { dir, ledger } = await copiedFolder(t);
  const Copy = FolderCopy as unknown as new (...args: unknown[]) => FolderCopy;
  const copy = new Copy(dir, ledger, {
    uri: "s3://b/index",
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
    savedInCopy: true,
  });
  t.after(() => copy.close());
  const listing = Promise.withResolvers<boolean>();
  t.after(() => listing.resolve(true));
  const none = async () => {};
  const opened = { publish: none, deleted: none, close: none, tidy: () => listing.promise };
  Object.assign(copy, { opened: Promise.resolve(opened), first: false });
  ledger.mark("taken", "a takeover");
  await copy.confirmed({ until: performance.now() + 5_000 });
  assert.equal(ledger.marks().taken, "a takeover");
  // What says that a removal is complete still waits for them.
  const reached = copy.reach(true);
  listing.resolve(true);
  assert.equal(await reached, true);
  assert.equal(ledger.marks().taken, undefined);
});

test("the copy has not let go of removed files when its tidy could not tell which they are", async (t) => {
  const { dir, ledger } = await copiedFolder(t);
  const Copy = FolderCopy as unknown as new (...args: unknown[]) => FolderCopy;
  const copy = new Copy(dir, ledger, {
    uri: "s3://b/index",
    options: {},
    credentialsEnv: { accessKeyId: "ID", secretAccessKey: "SECRET" },
    env: { ID: "id", SECRET: "secret" },
  });
  t.after(() => copy.close());
  let tidied = false;
  const none = async () => {};
  const opened = { publish: none, deleted: none, close: none, tidy: async () => tidied };
  Object.assign(copy, { opened: Promise.resolve(opened), first: false });
  assert.equal(await copy.reach(true), false);
  assert.equal(await copy.reach(), true);
  tidied = true;
  assert.equal(await copy.reach(true), true);
});
