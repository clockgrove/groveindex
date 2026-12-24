import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type Converter, mistralOcrConverter, pdfConverter } from "@clockgrove/groveconvert";
import { folderConversions } from "../src/conversion.ts";
import { serverScope } from "../src/sandbox.ts";
import { pdf, textPng } from "../test/helpers/documents.ts";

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
      { id: name, relPath: name, stat: file, read: async () => bytes },
    ]);
    assert.equal(forecast.files, 1);
    assert.equal(forecast.pages, 1);
    const result = await conversions.load(name, file, bytes);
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
    assert.equal((await planned.plan(name, file, async () => bytes)).mediaType, "text/plain");
    await withoutScratch(async () => {
      const conversions = folderConversions(".");
      const result = await conversions.load(name, file, bytes);
      assert.equal(result.document, undefined);
      assert.equal(result.plan.error?.code, "decode_failed");
      assert.equal(
        (await conversions.plan(name, file, async () => bytes)).error?.code,
        "decode_failed",
      );
      // Its type is known, so the conversion cannot start, which stops the run.
      await assert.rejects(planned.load(name, file, bytes), notStarted);
    });
  });
});

const notStarted = { code: "decode_failed", message: "Parser sandbox: could not start" };

async function withoutScratch(run: () => Promise<void>) {
  const tmp = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  try {
    await run();
  } finally {
    if (tmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = tmp;
  }
}

for (const mode of ["built-in", "duplicate ID", "injected"] as const) {
  test(`server PDF forecast and conversion require sandbox preparation after detection (${mode})`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "forecast-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const name = "report.pdf";
    const abs = join(root, name);
    const bytes = pdf(["Opening", "Discussion", "Conclusion"]);
    await writeFile(abs, bytes);
    const file = await stat(abs);
    const items = [{ id: name, relPath: name, stat: file, read: async () => bytes }];
    const calls: string[] = [];
    const extra: Converter = {
      id: mode === "injected" ? "custom-pdf" : "liteparse",
      revision: "custom",
      accepts: ["application/pdf"],
      leavesMachine: false,
      paid: false,
      deterministic: true,
      available: async () => true,
      async estimate(input) {
        calls.push("estimate");
        return {
          mediaType: input.mediaType,
          bytes: input.bytes.length,
          pages: 7,
          pagesExact: true,
        };
      },
      async convert(input) {
        calls.push("convert");
        assert.equal(input.mediaType, "application/pdf");
        assert.equal(input.name, name);
        assert.deepEqual(input.bytes, bytes);
        return { tree: { type: "root", children: [] }, anchors: [], warnings: [], assets: [] };
      },
    };
    const conversions = folderConversions(root, {
      converters: mode === "built-in" ? [] : [extra],
      convertWith: [extra.id],
    });
    await serverScope(async () => {
      const plan = await conversions.plan(name, file, async () => bytes);
      assert.equal(plan.mediaType, "application/pdf");
      assert.equal(plan.converter?.revision === extra.revision, mode === "injected");
      assert.equal((await conversions.forecast(items)).pages, mode === "injected" ? 7 : 3);
      assert.deepEqual(calls, mode === "injected" ? ["estimate"] : []);
      calls.length = 0;
      await withoutScratch(async () => {
        await assert.rejects(conversions.forecast(items), {
          name: "GroveIndexError",
          code: "decode_failed",
        });
        await assert.rejects(conversions.load(name, file, bytes), notStarted);
        assert.deepEqual(calls, []);
      });
      if (mode === "injected") {
        const loaded = await conversions.load(name, file, bytes);
        assert.ok(loaded.document);
        assert.deepEqual(calls, ["estimate", "convert"]);
      }
    });
  });
}

test("server hosted OCR forecasts count PDF pages outside the parent", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hosted-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "pages.pdf";
  const abs = join(root, name);
  await writeFile(abs, pdf(["First", "Second", "Third"]));
  const items = [{ id: name, relPath: name, stat: await stat(abs), read: () => readFile(abs) }];
  const hosted = mistralOcrConverter({
    retention: "provider-terms",
    id: "custom-ocr",
    keyEnv: "UNSET_FORECAST_KEY",
  });
  const conversions = folderConversions(root, { converters: [hosted], convertWith: [hosted.id] });
  const parentCounter = t.mock.method(pdfConverter, "estimate");
  await serverScope(async () => {
    const forecast = await conversions.forecast(items);
    assert.deepEqual(forecast.hosted, [
      { converter: hosted.id, files: 1, pages: 3, price: { usd: 0.012 } },
    ]);
    assert.equal(parentCounter.mock.callCount(), 0);
  });
});
