import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { Converter } from "@clockgrove/groveconvert";
import { imagePdf, textPng } from "../helpers/documents.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function scratch(prefix: string): Promise<string> {
  const dir = await tempDir(prefix);
  dirs.push(dir);
  return dir;
}

const PDF_WORDS = "Lantern harbour quietly glows";
const PNG_WORDS = "Copper falcons circle northward";

describe("scanned documents are read locally", () => {
  let folder: string;

  before(async () => {
    folder = await scratch("scans");
    await writeFile(join(folder, "scanned.pdf"), imagePdf(await textPng(PDF_WORDS)));
    await writeFile(join(folder, "photo.png"), await textPng(PNG_WORDS));
  });

  async function indexed(options: Parameters<typeof folderSource>[1] = {}) {
    const index = await LocalIndex.open({
      dir: await scratch("idx"),
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
      store: new MemoryStore(),
    });
    await syncSource(index, folderSource(folder, options));
    return index;
  }

  it("finds a PDF with no text layer and a photo of printed text by their words, with no network call", async () => {
    const calls: unknown[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = ((...args: unknown[]) => {
      calls.push(args[0]);
      throw new Error("no network while indexing");
    }) as typeof fetch;
    let index: LocalIndex;
    try {
      index = await indexed();
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(calls, []);
    const pdfHit = (await index.find({ words: "lantern harbour", limit: 3 })).hits[0];
    assert.equal(pdfHit?.id, "scanned.pdf");
    const pngHit = (await index.find({ words: "copper falcons", limit: 3 })).hits[0];
    assert.equal(pngHit?.id, "photo.png");
    assert.equal(pngHit?.fields.media, "image");
  });

  it("never sends a native image to a hosted converter that accepts it", async () => {
    let calls = 0;
    const hosted: Converter = {
      id: "hosted-png",
      revision: "1",
      accepts: ["image/png"],
      leavesMachine: true,
      paid: true,
      deterministic: false,
      available: async () => true,
      estimate: async () => ({
        mediaType: "image/png",
        bytes: 100,
        pages: 1,
        pagesExact: true,
        calls: 1,
      }),
      convert: async () => {
        calls += 1;
        throw new Error("hosted-png must not run on a native image");
      },
    };
    const index = await indexed({ converters: [hosted], convertWith: ["hosted-png"] });
    assert.equal(calls, 0);
    const pdfHit = (await index.find({ words: "lantern harbour", limit: 3 })).hits[0];
    assert.equal(pdfHit?.id, "scanned.pdf");
  });
});
