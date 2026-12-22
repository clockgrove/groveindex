import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Converter, defaultRegistry } from "@clockgrove/groveconvert";
import groveConvertPackage from "@clockgrove/groveconvert/package.json" with { type: "json" };
import { main } from "../src/cli.ts";
import { pendingSource, syncSource } from "../src/contract.ts";
import { FOLDER_FIELDS, folderSource } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import {
  closeIndex,
  folderStatus,
  indexFolder,
  openSurfaceIndex,
  pendingFolder,
} from "../src/surface.ts";
import { documentFolder, zip } from "./helpers/documents.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const dirs: string[] = [];
after(() => cleanup(...dirs));

async function scratch(prefix: string): Promise<string> {
  const dir = await tempDir(prefix);
  dirs.push(dir);
  return dir;
}

async function writeFolder(files: Record<string, Uint8Array | string>): Promise<string> {
  const root = await scratch("docs");
  for (const [name, bytes] of Object.entries(files)) await writeFile(join(root, name), bytes);
  return root;
}

async function walkFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(e.parentPath, e.name);
    if (e.isDirectory()) out.push(...(await walkFiles(p)));
    else out.push(p);
  }
  return out;
}

async function openLocal(): Promise<LocalIndex> {
  return LocalIndex.open({
    dir: await scratch("idx"),
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    store: new MemoryStore(FOLDER_FIELDS),
  });
}

const textOf = (words: string) => ({
  type: "root" as const,
  children: [{ type: "paragraph" as const, children: [{ type: "text" as const, value: words }] }],
});

const WORDS: [string, string, Record<string, unknown>][] = [
  ["report.pdf", "Basalt turbines spin at dawn", { page: 2 }],
  ["notes.docx", "Copper lanterns rust within a week", { section: ["Findings"] }],
  ["deck.pptx", "Quarterly orchids bloom early", { slide: 2 }],
  ["budget.xlsx", "Velvet hammocks", { sheet: "Costs", range: "A1:B3" }],
  ["message.eml", "granite pelicans arrive on Thursday", { section: ["body"] }],
  ["page.html", "Lunar kelp drifts northward", { section: ["Guide > Tides"] }],
  ["talk.srt", "Marble foxes sing in winter", { startS: 5.5, endS: 9.25 }],
];

const MEDIA_TYPES: Record<string, string> = {
  "report.pdf": "application/pdf",
  "notes.docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "deck.pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "budget.xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "message.eml": "message/rfc822",
  "page.html": "text/html",
  "talk.srt": "application/x-subrip",
};
const CONVERTERS: Record<string, string> = {
  "report.pdf": "liteparse",
  "notes.docx": "anydoc",
  "deck.pptx": "anydoc",
  "budget.xlsx": "xlsx",
  "message.eml": "email",
  "page.html": "html",
  "talk.srt": "captions",
};

const registry = defaultRegistry();
const REVISIONS = new Map(
  Object.values(CONVERTERS).map((id) => [id, registry.get(id)?.revision] as const),
);

it("reads blank and odd texts, and reports a damaged document", async () => {
  const folder = await writeFolder({
    "empty.py": "",
    "blank.txt": " \n",
    "bell.log": "a bell \x07 rang",
    "damaged.pdf": "not a PDF",
    "binary.dat": new Uint8Array([0, 1, 2, 3]),
  });
  const index = await openLocal();
  const { unread } = await syncSource(index, folderSource(folder));
  assert.deepEqual(unread?.map((u) => u.id).sort(), ["binary.dat", "damaged.pdf"]);
  const { hits } = await index.find({ words: "bell rang", mode: "keyword" });
  assert.equal(hits[0]?.id, "bell.log");
  await index.close();
});

it("reads calendars, and an archive's file names", async () => {
  const folder = await writeFolder({
    "week.ics":
      "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:1\r\nDTSTART:20260105T090000Z\r\nSUMMARY:Lighthouse survey\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    "bundle.zip": zip({ "plans/harbour.txt": "words kept inside" }),
  });
  const index = await openLocal();
  await syncSource(index, folderSource(folder));
  const ids = async (words: string) =>
    (await index.find({ words, mode: "keyword" })).hits.map((h) => h.id);
  assert.deepEqual(await ids("lighthouse survey"), ["week.ics"]);
  assert.deepEqual(await ids("harbour"), ["bundle.zip"]);
  assert.deepEqual(await ids("kept inside"), []);
  await index.close();
});

describe("a folder of documents, converted through GroveConvert", () => {
  let folder: string;
  let indexDir: string;
  let state: string;
  let fixture: Record<string, Uint8Array | string>;

  before(async () => {
    fixture = documentFolder();
    folder = await writeFolder(fixture);
    indexDir = await scratch("index");
    state = await scratch("state");
    const index = await openSurfaceIndex({
      folder,
      index: indexDir,
      state,
      embedder: "scripted",
    });
    try {
      await indexFolder(index, folder, { state });
    } finally {
      await closeIndex(index);
    }
  });

  const open = () => openSurfaceIndex({ folder, index: indexDir, state, embedder: "scripted" });

  for (const [file, words, anchor] of WORDS) {
    it(`finds ${file} by its words, at its anchor, with its provenance`, async () => {
      const index = await open();
      try {
        const { hits } = await index.find({ words, limit: 3 });
        const top = hits[0];
        assert.equal(top?.id, file);
        // LiteParse locates a PDF's text on its page.
        const { bbox, ...at } = (top?.anchor ?? {}) as Record<string, unknown>;
        assert.deepEqual(at, anchor);
        if (file === "report.pdf") assert.equal((bbox as number[]).length, 4);
        else assert.equal(bbox, undefined);
        assert.equal(top?.fields.media, "text");
        assert.deepEqual(top?.provenance, {
          origin: "folder",
          sourcePath: join(folder, file),
          sha256: createHash("sha256")
            .update(fixture[file] as string | Uint8Array)
            .digest("hex"),
          size: Buffer.byteLength(fixture[file] as string | Uint8Array),
          mediaType: MEDIA_TYPES[file],
          converter: { id: CONVERTERS[file], revision: REVISIONS.get(CONVERTERS[file] as string) },
        });
      } finally {
        await closeIndex(index);
      }
    });
  }

  it("names each converted document's source, size, media type and converter in its provenance", async () => {
    const docs = await folderSource(folder, { stateDir: state }).list();
    for (const [file] of WORDS) {
      const doc = docs.find((d) => d.id === file);
      const provenance = doc?.provenance;
      assert.equal(provenance?.sourcePath, join(folder, file));
      assert.equal(provenance?.size, Buffer.byteLength(fixture[file] as string | Uint8Array));
      assert.match(String(provenance?.sha256), /^[0-9a-f]{64}$/);
      assert.equal(typeof provenance?.mediaType, "string");
      assert.equal(typeof provenance?.converter?.id, "string");
      assert.equal(typeof provenance?.converter?.revision, "string");
      assert.equal(doc?.fields?.media, "text");
    }
  });

  it("keeps no document's bytes in the state or index directory", async () => {
    for (const dir of [state, indexDir]) {
      const files = await walkFiles(dir);
      assert.ok(files.length > 0);
      for (const file of files) {
        const kept = await readFile(file);
        for (const [name, bytes] of Object.entries(fixture)) {
          assert.equal(kept.includes(Buffer.from(bytes)), false, `${file} holds ${name}`);
        }
      }
    }
  });
});

describe("conversions are cached by file and converter revision", () => {
  it("converts each file once, and a changed file alone", async () => {
    const folder = await writeFolder(documentFolder());
    const stateDir = await scratch("state");
    const index = await openLocal();
    try {
      const run = async () => {
        const converted: string[] = [];
        await syncSource(
          index,
          folderSource(folder, { stateDir, onConvert: (path) => converted.push(path) }),
        );
        return converted.sort();
      };
      assert.equal((await run()).length, 7);
      assert.deepEqual(await run(), []);
      await writeFile(
        join(folder, "talk.srt"),
        "1\n00:00:01,000 --> 00:00:02,000\nNew words here.\n",
      );
      assert.deepEqual(await run(), ["talk.srt"]);
    } finally {
      await index.close();
    }
  });

  it("gidx index converts an unchanged document recorded with pre-1.0 GroveConvert again", async () => {
    const folder = await writeFolder({ "page.html": "<html><body>moonlit lake</body></html>" });
    const state = await scratch("state");
    const indexDir = await scratch("index");
    const index = await openSurfaceIndex({ folder, index: indexDir, state, embedder: "scripted" });
    const source = folderSource(folder, { stateDir: state });
    const previous = "0.3.0";
    const current = groveConvertPackage.version;
    try {
      const [doc] = await source.list();
      assert.ok(doc);
      assert.ok(doc.version.endsWith(`:groveconvert@${current}`));
      await syncSource(index, {
        ...source,
        list: async () => [{ ...doc, version: doc.version.slice(0, -current.length) + previous }],
      });
    } finally {
      await closeIndex(index);
    }
    const files = await walkFiles(join(state, "conversions", "documents"));
    assert.equal(files.length, 1);
    const cached = files[0] as string;
    const read = async () => JSON.parse(await readFile(cached, "utf8")).document;
    const old = JSON.parse(await readFile(cached, "utf8"));
    old.document.producer.version = previous;
    old.document.markdown = "outdated conversion";
    await writeFile(cached, JSON.stringify(old));

    let stderr = "";
    const code = await main(
      [
        "--folder",
        folder,
        "--index",
        indexDir,
        "--state",
        state,
        "--embedder",
        "scripted",
        "index",
      ],
      { stdout: () => {}, stderr: (t) => (stderr += t) },
    );
    assert.equal(code, 0, stderr);
    const fresh = await read();
    assert.equal(fresh.producer.version, current);
    assert.match(fresh.markdown, /moonlit lake/);
  });

  const pageHtml = (revision: string, text: string): Converter => ({
    id: "page-html",
    revision,
    accepts: ["text/html"],
    leavesMachine: false,
    paid: false,
    deterministic: true,
    available: async () => true,
    estimate: async () => ({ mediaType: "text/html", bytes: 1, pages: 1, pagesExact: true }),
    convert: async () => ({ tree: textOf(text), anchors: [], warnings: [], assets: [] }),
  });

  it("re-converts only the files of an upgraded converter, and reports a conversion whose source is gone", async () => {
    const folder = await writeFolder(documentFolder());
    const stateDir = await scratch("state");
    const index = await openLocal();
    const source = (revision: string, text: string, converted: string[] = []) =>
      folderSource(folder, {
        stateDir,
        converters: [pageHtml(revision, text)],
        convertWith: ["page-html"],
        onConvert: (path) => converted.push(path),
      });
    try {
      const first: string[] = [];
      await syncSource(index, source("1", "amber walruses sleep", first));
      assert.equal(first.length, 7);
      assert.equal(
        (await index.find({ words: "amber walruses sleep", limit: 1 })).hits[0]?.id,
        "page.html",
      );

      const second = source("2", "cobalt herons wade", []);
      const stale = (await second.conversionStatus?.())?.stale ?? [];
      assert.deepEqual(
        stale.map((s) => [s.id, s.converter, s.reason]),
        [["page.html", "page-html", "converter_revised"]],
      );
      const converted: string[] = [];
      await syncSource(index, source("2", "cobalt herons wade", converted));
      assert.deepEqual(converted, ["page.html"]);
      assert.equal(
        (await index.find({ words: "cobalt herons wade", limit: 1 })).hits[0]?.id,
        "page.html",
      );

      await rm(join(folder, "page.html"));
      const gone = (await source("3", "x").conversionStatus?.())?.stale ?? [];
      const entry = gone.find((s) => s.id === "page.html");
      assert.equal(entry?.reason, "source_missing");
      assert.ok(entry?.message);
      assert.ok((await walkFiles(join(stateDir, "conversions", "documents"))).length > 0);
    } finally {
      await index.close();
    }
  });
});

describe("forecasting conversions", () => {
  const hosted = (
    id: string,
    price?: { usd: number; source: string; read: string },
  ): Converter => ({
    id,
    revision: "1",
    accepts: ["application/pdf"],
    leavesMachine: true,
    paid: true,
    deterministic: false,
    available: async () => true,
    estimate: async () => ({
      mediaType: "application/pdf",
      bytes: 100,
      pages: 2,
      pagesExact: true,
      calls: 2,
      ...(price && { price }),
    }),
    convert: async () => {
      throw new Error(`${id} must not run`);
    },
  });
  const quote = { usd: 0.004, source: "https://example.test/prices", read: "2026-12-01" };

  it("counts files and pages without converting, and runs a hosted converter only when named", async () => {
    const folder = await writeFolder(documentFolder());
    const stateDir = await scratch("state");
    const index = await openLocal();
    try {
      const converted: string[] = [];
      const make = (convertWith?: string[], extra: Converter[] = []) =>
        folderSource(folder, {
          stateDir,
          converters: extra,
          ...(convertWith && { convertWith }),
          onConvert: (path) => converted.push(path),
        });
      const plain = await pendingSource(index, make());
      assert.equal(plain.conversion?.files, 7);
      assert.ok((plain.conversion?.pages ?? 0) >= 7);
      assert.deepEqual(plain.conversion?.hosted, []);

      const unnamed = await pendingSource(index, make(undefined, [hosted("fake-ocr", quote)]));
      assert.deepEqual(unnamed.conversion?.hosted, []);

      const named = await pendingSource(index, make(["fake-ocr"], [hosted("fake-ocr", quote)]));
      assert.equal(named.conversion?.hosted.length, 1);
      assert.deepEqual(
        named.conversion?.hosted.map((h) => [h.converter, h.files, h.pages]),
        [["fake-ocr", 1, 2]],
      );
      assert.deepEqual(named.conversion?.hosted[0]?.price, { usd: 0.004 });

      const unpriced = await pendingSource(index, make(["fake-ocr"], [hosted("fake-ocr")]));
      assert.equal(unpriced.conversion?.hosted[0]?.price, "unknown");

      assert.deepEqual(converted, []);
      const kept = await readdir(join(stateDir, "conversions", "documents")).catch(() => []);
      assert.deepEqual(kept, []);

      await syncSource(index, make(undefined, [hosted("fake-ocr", quote)]));
      assert.equal(converted.length, 7);
    } finally {
      await index.close();
    }
  });

  it("reports the same through the surface", async () => {
    const folder = await writeFolder(documentFolder());
    const state = await scratch("state");
    const index = await openSurfaceIndex({
      folder,
      index: await scratch("idx"),
      state,
      embedder: "scripted",
    });
    try {
      const pending = await pendingFolder(index, folder, { state });
      assert.equal(pending.conversion?.files, 7);
      assert.deepEqual(pending.conversion?.hosted, []);
    } finally {
      await closeIndex(index);
    }
  });
});

describe("what a folder's conversions report", () => {
  let folder: string;
  let indexDir: string;
  let state: string;

  before(async () => {
    folder = await writeFolder({
      ...documentFolder(),
      "broken.pdf": "%PDF-1.4\nnot really",
    });
    indexDir = await scratch("index");
    state = await scratch("state");
    const index = await openSurfaceIndex({ folder, index: indexDir, state, embedder: "scripted" });
    try {
      await indexFolder(index, folder, { state });
    } finally {
      await closeIndex(index);
    }
  });

  it("does not list the wasm alternative as missing while native liteparse is available, and keeps a broken file's warning", async () => {
    const index = await openSurfaceIndex({ folder, index: indexDir, state, embedder: "scripted" });
    try {
      const status = await folderStatus(index, folder, { state });
      const missing = status.conversion?.missing.find((m) => m.converter === "liteparse-wasm");
      assert.equal(missing, undefined);
      const warning = status.conversion?.warnings.find((w) => w.id === "broken.pdf");
      assert.ok(warning?.code);
    } finally {
      await closeIndex(index);
    }
  });

  it("prints them in gidx status", async () => {
    let stdout = "";
    let stderr = "";
    const code = await main(
      [
        "--folder",
        folder,
        "--index",
        indexDir,
        "--state",
        state,
        "--embedder",
        "scripted",
        "status",
      ],
      { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
    );
    assert.equal(code, 0, stderr);
    assert.doesNotMatch(stdout, /^converter liteparse-wasm: missing/m);
    assert.match(stdout, /^warning broken\.pdf: \S+: /m);
  });

  it("prints a conversion by an older converter revision whose source is gone as stale in gidx status", async () => {
    // The ledger as an older revision of the html converter left it.
    const ledgers = await walkFiles(join(state, "conversions", "folders"));
    assert.equal(ledgers.length, 1);
    const ledgerFile = ledgers[0] as string;
    const ledger = JSON.parse(await readFile(ledgerFile, "utf8"));
    assert.equal(ledger.files["page.html"].converter, "html");
    ledger.files["page.html"].revision = "0";
    await writeFile(ledgerFile, JSON.stringify(ledger));
    await rm(join(folder, "page.html"));
    let stdout = "";
    let stderr = "";
    const code = await main(
      [
        "--folder",
        folder,
        "--index",
        indexDir,
        "--state",
        state,
        "--embedder",
        "scripted",
        "status",
      ],
      { stdout: (t) => (stdout += t), stderr: (t) => (stderr += t) },
    );
    assert.equal(code, 0, stderr);
    assert.match(stdout, /^stale page\.html: source_missing: .*html@0.*html@\d+/m);
  });

  it("reports a conversion whose source is gone and whose converter was revised as stale", async () => {
    const folder = await writeFolder(documentFolder());
    const state = await scratch("state");
    const index = await openSurfaceIndex({
      folder,
      index: await scratch("index"),
      state,
      embedder: "scripted",
    });
    const pageHtml = (revision: string): Converter => ({
      id: "page-html",
      revision,
      accepts: ["text/html"],
      leavesMachine: false,
      paid: false,
      deterministic: true,
      available: async () => true,
      estimate: async () => ({ mediaType: "text/html", bytes: 1, pages: 1, pagesExact: true }),
      convert: async () => ({ tree: textOf("tide tables"), anchors: [], warnings: [], assets: [] }),
    });
    try {
      const named = { state, convertWith: ["page-html"] };
      await indexFolder(index, folder, { ...named, converters: [pageHtml("1")] });
      await rm(join(folder, "page.html"));
      const status = await folderStatus(index, folder, { ...named, converters: [pageHtml("2")] });
      const stale = status.conversion?.stale.find((s) => s.id === "page.html");
      assert.equal(stale?.reason, "source_missing");
      assert.ok(stale?.message);
    } finally {
      await closeIndex(index);
    }
  });
});

describe("review fixes for a folder's conversions", () => {
  const counting = (id: string, calls: string[], fail = false): Converter => ({
    id,
    revision: "1",
    accepts: ["application/pdf", "text/html"],
    leavesMachine: false,
    paid: false,
    deterministic: true,
    available: async () => true,
    estimate: async () => ({
      mediaType: "application/pdf",
      bytes: 1,
      pages: 1,
      pagesExact: true,
    }),
    convert: async () => {
      calls.push(id);
      if (fail) throw new Error(`${id} cannot read this file`);
      return { tree: textOf("saffron gulls"), anchors: [], warnings: [], assets: [] };
    },
  });

  it("forecasts a file whose conversion failed without converting it again", async () => {
    const folder = await writeFolder({ "broken.pdf": "%PDF-1.4\nnot really" });
    const stateDir = await scratch("state");
    const index = await openLocal();
    const calls: string[] = [];
    const source = () =>
      folderSource(folder, {
        stateDir,
        converters: [counting("failing-pdf", calls, true)],
        convertWith: ["failing-pdf"],
      });
    try {
      await syncSource(index, source());
      assert.deepEqual(calls, ["failing-pdf"]);
      const pending = await pendingSource(index, source());
      assert.deepEqual(calls, ["failing-pdf"]);
      assert.deepEqual(pending.conversion?.ids, ["broken.pdf"]);
      assert.equal(pending.conversion?.files, 1);
    } finally {
      await index.close();
    }
  });

  it("refuses a converter id no converter has", () => {
    assert.throws(
      () => folderSource(".", { convertWith: ["mistral-orc"] }),
      (e: unknown) => (e as { code?: string }).code === "invalid_input",
    );
  });

  it("reports no stale conversion when only the named converter differs from the default", async () => {
    const folder = await writeFolder({ "page.html": "<html><body><p>x</p></body></html>" });
    const stateDir = await scratch("state");
    const index = await openLocal();
    const calls: string[] = [];
    try {
      await syncSource(
        index,
        folderSource(folder, {
          stateDir,
          converters: [counting("page-html", calls)],
          convertWith: ["page-html"],
        }),
      );
      assert.deepEqual(calls, ["page-html"]);
      const status = await folderSource(folder, {
        stateDir,
        converters: [counting("page-html", calls)],
      }).conversionStatus?.();
      assert.deepEqual(status?.stale, []);
    } finally {
      await index.close();
    }
  });

  it("keeps a file named __proto__ as a ledger key, not a prototype", async () => {
    const folder = await writeFolder({ ["__proto__"]: "indigo otters" });
    const stateDir = await scratch("state");
    const index = await openLocal();
    try {
      await syncSource(index, folderSource(folder, { stateDir }));
      const [ledgerFile] = await walkFiles(join(stateDir, "conversions", "folders"));
      const ledger = JSON.parse(await readFile(ledgerFile as string, "utf8"));
      assert.ok(Object.hasOwn(ledger.files, "__proto__"));
      assert.equal(({} as { sha256?: string }).sha256, undefined);
    } finally {
      await index.close();
    }
  });
});
