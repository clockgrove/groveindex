import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRegistry } from "@clockgrove/groveconvert";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { canonicalizePut } from "../src/push.ts";
import { convertFile, detectFile, estimateFile } from "../src/parser.ts";
import { serverScope } from "../src/sandbox.ts";
import { textPng } from "../test/helpers/documents.ts";

const liteparse = defaultRegistry().get("liteparse")!;

test("the sandbox detects, estimates and OCRs a printed image", async () => {
  const words = "Copper falcons circle northward";
  const png = await textPng(words);
  await serverScope(async () => {
    assert.equal(await detectFile(png, "photo.png"), "image/png");
    assert.equal((await estimateFile(png, "photo.png", liteparse)).pages, 1);
    const result = await convertFile(png, { name: "photo.png", converter: liteparse });
    assert.equal(result.document.markdown.trim(), words);
  });
});
test("the sandbox converts text by its declared type", async () => {
  const result = await serverScope(() =>
    convertFile(Buffer.from("hello"), { hints: { mediaType: "text/plain" } }),
  );
  assert.equal(result.document.markdown.trim(), "hello");
});
test("a server reads a pushed file as a folder does, and reports one GroveConvert refuses", async () => {
  const push = (bytes: Buffer, mediaType: string) =>
    serverScope(() =>
      canonicalizePut({ id: "x", bytes: bytes.toString("base64"), mediaType }, FOLDER_FIELDS),
    );
  const page = await push(Buffer.from("<h1>Tide</h1><p>High at noon</p>"), "text/html");
  assert.equal(page.source.text?.trim(), "# Tide\n\nHigh at noon");
  await assert.rejects(push(Buffer.from([0, 1, 2]), "application/octet-stream"), {
    code: "unsupported_media",
  });
});
