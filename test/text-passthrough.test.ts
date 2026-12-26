import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { canonicalizePut, readPut, readPutFile } from "../src/push.ts";
import { serverScope } from "../src/sandbox.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

test("a server reads Markdown sent as text without a sandbox, and every file in the sandbox or not at all", async () => {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  try {
    await serverScope(async () => {
      const markdown = "# Tide\n\n<details>\n<summary>More</summary>\nhigh water\n\n</details>\n";
      const md = await canonicalizePut({ id: "md", markdown }, FOLDER_FIELDS);
      assert.equal(md.source.text, "# Tide\n\nMore\n\nhigh water\n");
      assert.equal(md.source.provenance?.mediaType, "text/markdown");
      const marker = "PK\x03\x04";
      const literal = await canonicalizePut({ id: "note", markdown: marker }, FOLDER_FIELDS);
      assert.equal(literal.source.text, marker + "\n");
      const prefix = "%PDF-1.4\n1 0 obj";
      const note = await canonicalizePut({ id: "pdf", markdown: prefix }, FOLDER_FIELDS);
      assert.equal(note.source.text, prefix + "\n");
      await assert.rejects(
        canonicalizePut({ id: "file", markdown: marker + "\x14\x00" }, FOLDER_FIELDS),
      );
      const bytes = Buffer.from("harbour").toString("base64");
      for (const mediaType of ["text/plain", "text/markdown", "text/csv", "application/pdf"]) {
        await assert.rejects(canonicalizePut({ id: "file", bytes, mediaType }, FOLDER_FIELDS), {
          code: "decode_failed",
          message: /^Document "file": Parser sandbox: /,
          hint: /can go in `markdown`/,
        });
      }
    });
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test("a pushed file is read as its declared type, whatever its id ends in", async () => {
  const push = async (id: string, body: string, mediaType: string) =>
    (
      await canonicalizePut(
        { id, bytes: Buffer.from(body).toString("base64"), mediaType },
        FOLDER_FIELDS,
      )
    ).source;
  const page = await push("notes.md", "<h1>Tide</h1><p>High at <b>noon</b></p>", "text/html");
  assert.equal(page.text?.trim(), "# Tide\n\nHigh at **noon**");
  assert.equal(page.provenance?.converter?.id.split("@").at(-2), "clockgrove/groveconvert/html");
  await assert.rejects(push("x", "\0\x01\x02", "application/octet-stream"), {
    code: "unsupported_media",
    message: /^Document "x": /,
  });
});

test("Markdown pushed as text gives the views its file gives", async () => {
  const markdown = "# Harbour\n\nIntro.\n\n## Tides\n\nHigh at noon.\n\n### Neap\n\nLower.\n";
  const views = async (body: { markdown: string } | { bytes: string; mediaType: string }) => {
    const { loaded } = await canonicalizePut({ id: "note", ...body }, FOLDER_FIELDS);
    return loaded.views.map(({ kind, text, anchor }) => ({ kind, text, anchor }));
  };
  const file = { bytes: Buffer.from(markdown).toString("base64"), mediaType: "text/markdown" };
  assert.deepEqual(await views({ markdown }), await views(file));
});

test("local and client-side files labelled as text still undergo content detection", async (t) => {
  const dir = await tempDir("put-rtf");
  t.after(() => cleanup(dir));
  const file = join(dir, "note.txt");
  await writeFile(file, String.raw`{\rtf1\ansi is on the hinges}`);
  const doc = { id: "local", file, mediaType: "text/plain" };
  const local = await readPut(doc);
  const remote = await readPutFile(doc);
  const fromFile = await canonicalizePut(local.doc, FOLDER_FIELDS, {}, undefined, local.sourcePath);
  const fromClient = await canonicalizePut(remote, FOLDER_FIELDS);
  assert.equal(fromFile.source.text?.trim(), "is on the hinges");
  assert.equal(fromClient.source.text, fromFile.source.text);
});
