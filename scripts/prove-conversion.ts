import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { folderConversions } from "../src/conversion.ts";
import { serverScope } from "../src/sandbox.ts";
import { textPng } from "../test/helpers/documents.ts";

test("server folder conversion forecasts and reads scanned words", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "conversion-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "photo.png";
  const path = join(root, name);
  const words = "Copper falcons circle northward";
  const bytes = await textPng(words);
  await writeFile(path, bytes);
  const file = await stat(path);
  const conversions = folderConversions(root);
  await serverScope(async () => {
    const forecast = await conversions.forecast([
      { id: name, relPath: name, abs: path, stat: file },
    ]);
    assert.equal(forecast.files, 1);
    assert.equal(forecast.pages, 1);
    const result = await conversions.load(name, path, file, bytes);
    assert.equal(result.plan.ocr, true);
    assert.equal(result.document?.markdown.trim(), words);
  });
});

test("server detection and conversion fail closed when private scratch cannot be created", async () => {
  const name = "note.txt";
  const bytes = Buffer.from("hello");
  const file = { size: bytes.length, mtimeMs: 1 };
  const planned = folderConversions(".");
  await serverScope(async () => {
    assert.equal((await planned.plan(name, name, file, bytes)).mediaType, "text/plain");
    const tmp = process.env.TMPDIR;
    process.env.TMPDIR = import.meta.filename;
    try {
      for (const conversions of [folderConversions("."), planned]) {
        const result = await conversions.load(name, name, file, bytes);
        assert.equal(result.document, undefined);
        assert.equal(result.plan.error?.code, "decode_failed");
        assert.equal(
          (await conversions.plan(name, name, file, bytes)).error?.code,
          "decode_failed",
        );
      }
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = tmp;
    }
  });
});
