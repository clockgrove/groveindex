import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { run } from "../../src/parser-work.ts";
import { CHARACTERS } from "../../src/passages.ts";
import { canonicalizePut, resolvedBlob } from "../../src/push.ts";
import { serverScope } from "../../src/sandbox.ts";

function withoutSandbox(t: TestContext, work: () => Promise<void>) {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  return serverScope(work);
}

const types = ["text/plain", "text/markdown"];
const inline = (mediaType: string, text: string) => ({
  id: "note",
  mediaType,
  bytes: Buffer.from(text).toString("base64"),
});

test("fallback passages match the sandbox for both inline text types", (t) =>
  withoutSandbox(t, async () => {
    const text = "# Harbour\n\n" + "Waves break against the **pier**.\n\n".repeat(80);
    for (const mediaType of types) {
      const doc = inline(mediaType, text);
      const reply = await run(
        {
          op: "text",
          name: "",
          converter: mediaType === "text/plain" ? "text" : "markdown",
          hints: { mediaType },
          cut: { id: doc.id, model: { window: CHARACTERS.window, measure: "characters" } },
        },
        Buffer.from(text),
      );
      assert.ok(
        typeof reply === "object" && "document" in reply && reply.cut && reply.cut.views.length > 1,
      );
      const { source, loaded } = await canonicalizePut(
        doc,
        FOLDER_FIELDS,
        {},
        undefined,
        undefined,
        CHARACTERS,
      );
      assert.equal(source.text, reply.document.markdown);
      assert.deepEqual(loaded.views, reply.cut.views);
    }
  }));

test("fallback converter keeps literal prefixes and refuses binary input", (t) =>
  withoutSandbox(t, async () => {
    for (const mediaType of types) {
      for (const text of ["%PDF-1.7 on the hinges", String.raw`{\rtf1\ansi brass hinges}`]) {
        const { source } = await canonicalizePut(inline(mediaType, text), FOLDER_FIELDS);
        assert.equal(source.text?.trim(), text);
      }
      await assert.rejects(canonicalizePut(inline(mediaType, "\0".repeat(12)), FOLDER_FIELDS), {
        code: "unsupported_media",
      });
    }
  }));

test("fallback size includes the converted text's trailing newline", (t) =>
  withoutSandbox(t, async () => {
    for (const mediaType of types) {
      const doc = inline(mediaType, "café");
      await assert.rejects(canonicalizePut(doc, FOLDER_FIELDS, {}, 5), {
        code: "payload_too_large",
        details: { id: doc.id, size: 6, limit: 5 },
      });
      assert.equal((await canonicalizePut(doc, FOLDER_FIELDS, {}, 6)).source.text, "café\n");
    }
  }));

test("sandbox required for a file, fetched URL, resolved blob and other formats", (t) =>
  withoutSandbox(t, async () => {
    const refused = { code: "decode_failed", message: /^Document "note": Parser sandbox:/ };
    for (const mediaType of types) {
      const doc = inline(mediaType, "harbour");
      const blob = { ...doc, [resolvedBlob]: true };
      await assert.rejects(canonicalizePut(doc, FOLDER_FIELDS, {}, undefined, "note.txt"), refused);
      await assert.rejects(
        canonicalizePut(doc, FOLDER_FIELDS, {}, undefined, undefined, undefined, true),
        refused,
      );
      await assert.rejects(canonicalizePut(blob, FOLDER_FIELDS), refused);
    }
    await assert.rejects(canonicalizePut(inline("text/html", "harbour"), FOLDER_FIELDS), refused);
  }));
