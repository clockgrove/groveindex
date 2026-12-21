import assert from "node:assert/strict";
import { test } from "node:test";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { canonicalizePut } from "../src/push.ts";
import { serverScope } from "../src/sandbox.ts";

test("server puts wrap plain text and Markdown without scratch but fail closed for CSV", async () => {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  try {
    await serverScope(async () => {
      const bytes = Buffer.from("\uFEFFharbour").toString("base64");
      const plain = await canonicalizePut(
        { id: "plain", bytes, mediaType: "text/plain; charset=utf-8" },
        FOLDER_FIELDS,
      );
      assert.equal(plain.source.text, "harbour");
      assert.equal(plain.source.provenance?.mediaType, "text/plain");
      const md = await canonicalizePut({ id: "md", markdown: "# Tide" }, FOLDER_FIELDS);
      assert.equal(md.source.text, "# Tide");
      assert.equal(md.source.provenance?.mediaType, "text/markdown");
      await assert.rejects(
        canonicalizePut({ id: "rows", bytes, mediaType: "text/csv" }, FOLDER_FIELDS),
        { code: "decode_failed" },
      );
    });
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});
