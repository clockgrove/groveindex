import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { AutoTokenizer } from "@huggingface/transformers";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { checkCanonical } from "../src/canonical.ts";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { processMemory } from "../src/memory.ts";
import { run } from "../src/parser-work.ts";
import { runtime } from "../src/parser.ts";
import { CHARACTERS, type ModelSpec, type PassageModel } from "../src/passages.ts";
import { canonicalizePut } from "../src/push.ts";
import { serverScope } from "../src/sandbox.ts";
import { viewsOf } from "../src/views.ts";

const pipe = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const paragraph = (n: number) =>
  Array.from(
    { length: 6 },
    (_, i) => `Sentence ${n}.${i} says that the water rises with the moon and falls again.`,
  ).join(" ");

const markdown = [
  "# Harbour log",
  "",
  paragraph(1),
  "",
  "## Tides",
  "",
  paragraph(2),
  "",
  "### Neap",
  "",
  paragraph(3),
  "",
  "- first item",
  "- second item",
  "",
  "| hour | height |",
  "| ---- | ------ |",
  "| 6 | 1.2 |",
  "| 12 | 3.4 |",
  "",
  "![a](a.png)",
  "",
  "## Moorings",
  "",
  paragraph(4),
  "",
  paragraph(5),
  "",
].join("\n");

async function tokenizerFolder() {
  const dir = await mkdtemp(join(tmpdir(), "tokenizer-"));
  const packed = await readFile(new URL("../src/tokenizers/bge.json.gz", import.meta.url));
  await writeFile(join(dir, "tokenizer.json"), gunzipSync(packed));
  await writeFile(join(dir, "tokenizer_config.json"), "{}");
  return dir;
}

async function inProcess(spec: ModelSpec | undefined): Promise<PassageModel | undefined> {
  if (!spec) return undefined;
  const { window, prefix, measure } = spec;
  let count: (text: string) => number;
  if (measure === "characters") count = (text) => text.length;
  else if (measure === "bytes") count = (text) => Buffer.byteLength(text);
  else {
    const tokenizer = await AutoTokenizer.from_pretrained(measure.tokenizer, {
      local_files_only: true,
    });
    count = (text) => tokenizer.encode(text).length;
  }
  return { window, ...(prefix !== undefined && { prefix }), measure, count };
}

const textViews = (views: { kind?: string }[]) => views.filter((v) => v.kind !== "image");

test("the sandbox's passages are the ones cut in the server's process", async () => {
  const dir = await tokenizerFolder();
  const models: (ModelSpec | undefined)[] = [
    undefined,
    { window: 200, measure: "characters" },
    { window: 120, measure: "bytes" },
    { window: 48, prefix: "passage: ", measure: { tokenizer: dir } },
  ];
  for (const spec of models) {
    const id = "log";
    const reply = pipe(
      (await run(
        { op: "markdown", name: "", cut: { id, ...(spec && { model: spec }) } },
        new TextEncoder().encode(markdown),
      )) as { document: CanonicalDocument; cut: { views: unknown[]; pictures: unknown[] } },
    );
    const expected = pipe(viewsOf(reply.document, {}, id, await inProcess(spec)));
    assert.deepEqual(reply.cut.views, textViews(expected));
    assert.deepEqual(
      reply.cut.pictures,
      expected.filter((v) => v.kind === "image").map((v) => v.anchor),
    );
    if (spec) assert.ok(reply.cut.views.length > 3, JSON.stringify(spec));
  }
});

function timedDocument(base: CanonicalDocument): CanonicalDocument {
  const start = base.markdown.indexOf("Sentence 2.0");
  const end = base.markdown.indexOf("### Neap");
  return {
    ...base,
    anchors: [...base.anchors, { id: "t1", startS: 4, endS: 19 }],
    segments: [...base.segments, { start, end, anchors: ["t1"] }],
  } as CanonicalDocument;
}

test("a canonical document is cut in the sandbox as in the server's process, and refused alike", async () => {
  const dir = await tokenizerFolder();
  const base = (
    (await run(
      { op: "markdown", name: "", cut: { id: "log" } },
      new TextEncoder().encode(markdown),
    )) as { document: CanonicalDocument }
  ).document;
  const document = checkCanonical("log", pipe(timedDocument(base)));
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  const models: (ModelSpec | undefined)[] = [
    undefined,
    { window: 200, measure: "characters" },
    { window: 48, prefix: "passage: ", measure: { tokenizer: dir } },
  ];
  for (const spec of models) {
    const id = "talk";
    const reply = pipe(
      (await run(
        { op: "canonical", name: "", cut: { id, ...(spec && { model: spec }) } },
        bytes,
      )) as { cut: { views: { kind: string }[]; pictures: unknown[] } },
    );
    const expected = pipe(viewsOf(document, {}, id, await inProcess(spec)));
    assert.deepEqual(reply.cut.views, textViews(expected));
    assert.ok(reply.cut.views.some((v) => v.kind === "transcript"));
  }

  const broken = new TextEncoder().encode(JSON.stringify({ ...document, anchors: "none" }));
  let expected: unknown;
  try {
    checkCanonical("talk", JSON.parse(Buffer.from(broken).toString("utf8")));
  } catch (error) {
    expected = error;
  }
  assert.ok(expected);
  const { code, message } = expected as { code: string; message: string };
  await assert.rejects(run({ op: "canonical", name: "", cut: { id: "talk" } }, broken), {
    code,
    message,
  });
});

test("a server that cannot start its sandbox still takes Markdown and canonical documents", async () => {
  const note = "# Tide\n\nHigh water at noon.\n\n## Neap\n\nLower at six.\n";
  const base = (
    (await run({ op: "markdown", name: "", cut: { id: "n" } }, new TextEncoder().encode(note))) as {
      document: CanonicalDocument;
    }
  ).document;
  const document = pipe(timedDocument({ ...base, markdown: note }));
  document.segments = [{ start: 0, end: note.length, anchors: ["t1"] }];
  const views = async (body: { markdown: string } | { document: CanonicalDocument }) => {
    const { loaded } = await canonicalizePut(
      { id: "n", ...body },
      FOLDER_FIELDS,
      {},
      undefined,
      undefined,
      CHARACTERS,
    );
    return loaded.views.map(({ kind, text, anchor }) => ({ kind, text, anchor }));
  };
  const outside = [await views({ markdown: note }), await views({ document })];
  assert.ok(outside[0]?.length);
  assert.ok(outside[1]?.some((v) => v.kind === "transcript"));

  const previous = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  try {
    await serverScope(async () => {
      assert.deepEqual(await views({ markdown: note }), outside[0]);
      assert.deepEqual(await views({ document }), outside[1]);
      const bytes = Buffer.from("harbour").toString("base64");
      await assert.rejects(
        canonicalizePut(
          { id: "file", bytes, mediaType: "text/plain" },
          FOLDER_FIELDS,
          {},
          undefined,
          undefined,
          CHARACTERS,
        ),
        { code: "decode_failed" },
      );
    });
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
});

test("a server reads pushed files for a model it cannot measure in the sandbox, as many at once as have a turn", {
  timeout: 120_000,
}, async () => {
  const model: PassageModel = { window: 1000, count: (input) => input.length };
  const turns = Math.max(1, Math.floor(processMemory() / (4 * 1024 ** 3)));
  const bytes = Buffer.from("The harbour is quiet at night.").toString("base64");
  const read = await serverScope(() =>
    Promise.all(
      Array.from({ length: turns }, (_, i) =>
        canonicalizePut(
          { id: `file-${i}`, bytes, mediaType: "text/plain" },
          FOLDER_FIELDS,
          {},
          undefined,
          undefined,
          model,
        ),
      ),
    ),
  );
  assert.equal(read.length, turns);
  for (const { loaded } of read) assert.match(JSON.stringify(loaded.views), /harbour is quiet/);
});

test("the files the sandbox holds are enough to cut with a tokenizer", async (t) => {
  const tokenizer = await tokenizerFolder();
  const root = await mkdtemp(join(tmpdir(), "sandbox-files-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Laid out in a folder of its own, a package the sandbox lacks is not found.
  const { files, links } = runtime(tokenizer);
  for (const [from, at] of files) await cp(from, join(root, at), { recursive: true });
  for (const [target, at] of links) {
    await mkdir(dirname(join(root, at)), { recursive: true });
    await symlink(join(root, target), join(root, at));
  }
  const request = {
    op: "markdown",
    name: "",
    cut: { id: "log", model: { window: 64, measure: { tokenizer: join(root, "tokenizer") } } },
  };
  const worker = pathToFileURL(join(root, "app/src/parser-work.ts")).href;
  const code = `const { run } = await import(${JSON.stringify(worker)});
    const { cut } = await run(${JSON.stringify(request)}, Buffer.from(${JSON.stringify(markdown)}));
    process.stdout.write(String(cut.views.length));`;
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "--eval",
    code,
  ]);
  assert.ok(Number(stdout) > 1, stdout);
});
