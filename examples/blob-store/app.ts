import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isStoreError, openBlobStore } from "@clockgrove/groveindex-store";

const [folder, file] = process.argv.slice(2);
if (!folder || !file) {
  console.error("usage: node app.ts <folder> <file-to-store>");
  process.exit(2);
}

try {
  const store = await openBlobStore(pathToFileURL(resolve(folder)).href);
  const bytes = new Uint8Array(await readFile(file));

  const hash = await store.put(bytes);
  console.log(`stored ${hash}`);
  console.log(`has ${await store.has(hash)}`);

  const back = await store.get(hash);
  assert.deepEqual(back, bytes);
  console.log(`read ${back.length} bytes, same`);

  const description = await store.describe();
  console.log(`identity ${description.identity}`);
  console.log(`auth ${description.auth}`);
  const put = description.operations.put;
  console.log(`put ${put.state} ${put.learnedBy}`);

  try {
    await openBlobStore("nowhere://example/blobs");
    throw new Error("an unknown scheme was opened");
  } catch (error) {
    if (!isStoreError(error)) throw error;
    console.log(`refused ${error.kind}: ${error.message}`);
  }
} catch (error) {
  console.error(error);
  process.exit(1);
}
