import assert from "node:assert/strict";
import { test } from "node:test";
import { FolderCopy } from "../src/folder-copy.ts";
import { copiedFolder } from "./helpers/copied-folder.ts";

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
