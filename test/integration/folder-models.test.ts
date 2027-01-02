import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { json } from "node:stream/consumers";
import { existsSync } from "node:fs";
import { readdir, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { needsFolderModel } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { closeIndex, indexFolder, loadEmbedder, openSurfaceIndex } from "../../src/surface.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";
import { PNG } from "pngjs";
import { convertFile } from "../../src/parser.ts";
import { docx, xlsx } from "../helpers/documents.ts";
import { gidx } from "../helpers/gidx.ts";

for (const via of ["CLI", "MCP", "library"]) {
  test(`${via} reports missing SigLIP before folder conversion`, async (t) => {
    const folder = await tempDir("missing-model");
    cleanupLast(t, folder);
    const models = join(folder, ".models");
    const state = join(folder, ".state");
    const note = join(folder, "note.md");
    await writeFile(note, "lantern");
    const picture = join(folder, "picture.png");
    await writeFile(picture, "image");
    await utimes(picture, 1, 2);
    await utimes(note, 1, 2);
    // A fixed dimension avoids probing the endpoint and leaves only the lazy image model.
    const textEndpoint = { baseUrl: "http://localhost:1", model: "test", dimension: 2 };
    const flags = [
      "--folder",
      folder,
      "--models",
      models,
      "--state",
      state,
      "--text-url",
      textEndpoint.baseUrl,
      "--text-model",
      textEndpoint.model,
      "--text-dimension",
      "2",
    ];
    const expected = {
      code: "model_missing",
      hint: "Run `gidx setup`, or call setupModel({ modelsDir }) from @clockgrove/groveindex.",
      details: { piece: "siglip2" },
    };
    if (via === "library") {
      const index = await openSurfaceIndex({ folder, models, state, textEndpoint });
      t.after(() => closeIndex(index));
      await assert.rejects(indexFolder(index, folder, { state }), (error) => {
        assert.ok(error instanceof Error);
        assert.partialDeepStrictEqual({ ...error }, expected);
        return true;
      });
    } else if (via === "CLI") {
      const result = await gidx(["index", "--json", ...flags]);
      assert.equal(result.code, 1);
      assert.partialDeepStrictEqual(JSON.parse(result.stderr).error, expected);
    } else {
      const client = new Client({ name: "test", version: "1" });
      await client.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ["src/cli.ts", "mcp", "--no-shared", ...flags],
          env: process.env as Record<string, string>,
          stderr: "ignore",
        }),
      );
      t.after(() => client.close());
      const result = await client.callTool({ name: "index", arguments: {} });
      assert.equal(result.isError, true);
      const [message] = result.content as { text: string }[];
      assert.partialDeepStrictEqual(JSON.parse(message!.text).error, expected);
    }
    assert.equal((await stat(picture)).atimeMs, 1000);
    assert.equal((await stat(note)).atimeMs, 1000);
    assert.equal(existsSync(join(state, "conversions")), false);
  });
}

async function textServer(t: TestContext) {
  const server = createServer(async (req, res) => {
    const { input } = (await json(req)) as { input: string[] };
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return { baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "test", dimension: 2 };
}

async function indexWithTextServer(t: TestContext, folder: string) {
  const endpoint = await textServer(t);
  return gidx([
    "index",
    folder,
    "--models",
    join(folder, ".models"),
    "--state",
    join(folder, ".state"),
    "--text-url",
    endpoint.baseUrl,
    "--text-model",
    endpoint.model,
    "--text-dimension",
    String(endpoint.dimension),
    "--json",
  ]);
}

function illustratedWord(text: string) {
  const parts = unzipSync(docx([["Summary", text]]));
  function insert(path: string, end: string, xml: string) {
    const part = parts[path];
    assert.ok(part);
    parts[path] = strToU8(strFromU8(part).replace(end, xml + end));
  }
  const rel = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const drawing = "http://schemas.openxmlformats.org/drawingml/2006";
  insert("[Content_Types].xml", "</Types>", '<Default Extension="png" ContentType="image/png"/>');
  insert(
    "word/_rels/document.xml.rels",
    "</Relationships>",
    `<Relationship Id="rId2" Type="${rel}/image" Target="media/image.png"/>`,
  );
  insert(
    "word/document.xml",
    "</w:body>",
    `<w:p><w:r><w:drawing>
    <wp:inline xmlns:wp="${drawing}/wordprocessingDrawing"><wp:extent cx="914400" cy="914400"/>
    <a:graphic xmlns:a="${drawing}/main"><a:graphicData uri="${drawing}/picture">
    <pic:pic xmlns:pic="${drawing}/picture"><pic:blipFill><a:blip xmlns:r="${rel}" r:embed="rId2"/></pic:blipFill></pic:pic>
    </a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`,
  );
  parts["word/media/image.png"] = new Uint8Array(
    PNG.sync.write(new PNG({ width: 96, height: 96 })),
  );
  return zipSync(parts);
}

test("Word edits and new documents reuse stored pictures without SigLIP", async (t) => {
  const folder = await tempDir("word-reuse");
  cleanupLast(t, folder);
  const state = join(folder, ".state");
  const options = {
    folder,
    state,
    models: join(folder, ".models"),
    textEndpoint: await textServer(t),
  };
  const file = join(folder, "letter.docx");
  await writeFile(file, illustratedWord("first"));
  // Seed the real store with a vector under the built-in model's identity.
  const image = await loadEmbedder(options);
  const seed = await openSurfaceIndex({
    ...options,
    embedder: {
      ...image,
      embedImages: async (images) => images.map(() => new Float32Array(image.dimension).fill(1)),
    },
  });
  try {
    assert.equal((await indexFolder(seed, folder, { state })).embeddedImages, 1);
  } finally {
    await closeIndex(seed);
  }
  const index = await openSurfaceIndex(options);
  t.after(() => closeIndex(index));
  await utimes(file, 1, 2);
  assert.equal((await indexFolder(index, folder, { state })).embeddedImages, 0);
  await writeFile(file, illustratedWord("edited"));
  assert.partialDeepStrictEqual(await indexFolder(index, folder, { state }), {
    written: 1,
    embeddedImages: 0,
  });
  await writeFile(join(folder, "another.docx"), illustratedWord("another"));
  assert.partialDeepStrictEqual(await indexFolder(index, folder, { state }), {
    written: 1,
    embeddedImages: 0,
  });
});

test("CLI stops at the first converted Word picture", async (t) => {
  const folder = await tempDir("word-pictures");
  cleanupLast(t, folder);
  const bytes = illustratedWord("lantern");
  const converted = await convertFile(bytes, { name: "report.docx" });
  assert.equal(converted.assets.size, 1);
  await writeFile(join(folder, "first.docx"), bytes);
  await writeFile(join(folder, "second.docx"), illustratedWord("Second"));
  const result = await indexWithTextServer(t, folder);
  assert.equal(result.code, 1, result.stdout);
  assert.partialDeepStrictEqual(JSON.parse(result.stderr).error, {
    code: "model_missing",
    hint: "Run `gidx setup`, or call setupModel({ modelsDir }) from @clockgrove/groveindex.",
    details: { piece: "siglip2" },
  });
  const cached = await readdir(join(folder, ".state", "conversions", "documents"), {
    recursive: true,
    withFileTypes: true,
  });
  assert.equal(cached.filter((entry) => entry.isFile()).length, 1);
});

test("CLI indexes picture-free Word, workbooks and HTML with a text endpoint and no SigLIP", async (t) => {
  const folder = await tempDir("text-formats");
  cleanupLast(t, folder);
  await writeFile(join(folder, "note.md"), "lantern");
  await writeFile(join(folder, "report.DOCX"), docx([["Summary", "lantern"]]));
  await writeFile(join(folder, "budget.xlsx"), xlsx("Costs", [["rent", "150"]]));
  const workbook = unzipSync(xlsx("Totals", [["total", "300"]]));
  workbook["xl/vbaProject.bin"] = new Uint8Array();
  await writeFile(join(folder, "report.XLSM"), zipSync(workbook));
  for (const ext of ["htm", "html", "xhtml"])
    await writeFile(join(folder, `page.${ext}`), `<html><body>lantern ${ext}</body></html>`);
  const result = await indexWithTextServer(t, folder);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).written, 7);
});

test("CLI preserves invalid folder errors before model setup", async (t) => {
  const root = await tempDir("invalid-folder");
  cleanupLast(t, root);
  const file = join(root, "file");
  await writeFile(file, "text");
  for (const path of [join(root, "missing"), file]) {
    const result = await gidx([
      "index",
      path,
      "--index",
      join(root, ".index"),
      "--models",
      join(root, ".models"),
      "--state",
      join(root, ".state"),
      "--json",
    ]);
    assert.equal(result.code, 1);
    const expected = {
      code: "invalid_input",
      hint: "Give the path of an existing folder.",
      details: { folder: path },
    };
    assert.partialDeepStrictEqual(JSON.parse(result.stderr).error, expected);
    await assert.rejects(needsFolderModel(path, new Map(), false, {}), expected);
  }
});

test("CLI indexes notes and reports Git LFS pointers without SigLIP", async (t) => {
  const folder = await tempDir("pointer-model");
  cleanupLast(t, folder);
  await writeFile(join(folder, "note.md"), "lantern");
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 5000\n`;
  await writeFile(join(folder, "photo.png"), pointer);
  await writeFile(join(folder, "report.docx"), pointer);
  const result = await indexWithTextServer(t, folder);
  assert.equal(result.code, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.written, 1);
  assert.deepEqual(out.leftOut, [
    { path: "photo.png", reason: "lfs_pointer" },
    { path: "report.docx", reason: "lfs_pointer" },
  ]);
  await writeFile(join(folder, "photo.png"), Buffer.alloc(pointer.length));
  assert.equal(await needsFolderModel(folder, new Map(), false, {}), true);
});

test("CLI indexes Markdown with a local text endpoint and no SigLIP", async (t) => {
  const folder = await tempDir("text-only");
  cleanupLast(t, folder);
  await writeFile(join(folder, "note.md"), "lantern");
  const result = await indexWithTextServer(t, folder);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).written, 1);
});

test("an indexed image needs no new image vector when only a note changes", async (t) => {
  const folder = await tempDir("image-version");
  cleanupLast(t, folder);
  const state = join(folder, ".state");
  const picture = join(folder, "picture.png");
  await writeFile(picture, "lantern");
  const index = await openSurfaceIndex({ folder, state, embedder: "scripted" });
  t.after(() => closeIndex(index));
  assert.ok(index instanceof LocalIndex);
  assert.equal((await indexFolder(index, folder, { state })).embeddedImages, 1);
  const versions = await index.folderVersions();
  await writeFile(join(folder, "note.md"), "more text");
  assert.equal(await needsFolderModel(folder, versions, false, {}), false);
  assert.equal(await needsFolderModel(folder, versions, true, {}), true);
  await writeFile(picture, "changed image");
  assert.equal(await needsFolderModel(folder, versions, false, {}), true);
});
