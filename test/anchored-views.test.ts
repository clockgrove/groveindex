import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, describe, it } from "node:test";
import { checkCanonical, convert } from "../src/canonical.ts";
import { GroveIndexError } from "../src/errors.ts";
import { FOLDER_FIELDS } from "../src/folder.ts";
import { LocalIndex } from "../src/local.ts";
import { canonicalize } from "../src/push.ts";
import { MemoryStore } from "../src/memory-store.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { MAX_CHUNK, viewsOf } from "../src/views.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const fixtures = fileURLToPath(new URL("./fixtures/documents/", import.meta.url));
const fixture = (name: string) => join(fixtures, name);
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const PNG_SHA256 = "c414cd0e204de974f73753c7e28d7638e7b3691bb8b1a2bab6b25bb7fed7ce77";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) l.close();
  await cleanup(...dirs);
});

async function open() {
  const dir = await tempDir("anchored");
  dirs.push(dir);
  const index = await LocalIndex.open({
    dir,
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
    store: new MemoryStore(),
  });
  locals.push(index);
  return index;
}

const loadReport = async () =>
  JSON.parse(await readFile(fixture("report.canonical.json"), "utf8")) as Record<string, unknown>;

const invalid = (e: unknown) => {
  assert.ok(e instanceof GroveIndexError, String(e));
  assert.equal(e.code, "invalid_input");
  return true;
};

describe("markdown views", () => {
  it("anchors a hit to its heading path and keeps the whole file as the document text", async () => {
    const index = await open();
    const file = fixture("guide.md");
    const whole = await readFile(file, "utf8");
    assert.ok(whole.length > 6000);
    await index.put({ id: "guide", file });
    const hit = (await index.find({ words: "zirconium flanges quarter turn" })).hits[0];
    assert.equal(hit?.id, "guide");
    assert.equal(hit.media, "text");
    assert.deepEqual(hit.anchor, { section: ["Title", "Section", "Subsection"] });
    assert.equal(
      hit.text,
      "### Subsection\n\nZirconium flanges require quarter turn tightening before pressure testing.",
    );
    const { source } = canonicalize(
      { id: "guide", bytes: Buffer.from(whole).toString("base64"), mediaType: "text/markdown" },
      FOLDER_FIELDS,
    );
    assert.equal(source.text, whole);
  });

  it("cuts at most MAX_CHUNK, splits a long section under one path, and ignores fenced hashes", async () => {
    const bytes = await readFile(fixture("guide.md"));
    const views = viewsOf(convert("guide", bytes, "text/markdown"));
    for (const v of views) assert.ok((v.text ?? "").length <= MAX_CHUNK, v.view);
    const long = views.filter(
      (v) => v.anchor && "section" in v.anchor && v.anchor.section[1] === "Long Section",
    );
    assert.ok(long.length >= 3, `${long.length} chunks`);
    for (const v of long) assert.deepEqual(v.anchor, { section: ["Title", "Long Section"] });
    const fenced = views.filter((v) => v.text?.includes("# Not A Heading inside fence"));
    assert.equal(fenced.length, 1);
    assert.deepEqual(fenced[0]?.anchor, { section: ["Title", "Scripts"] });
    assert.ok(fenced[0]?.text?.startsWith("Run the helper") || fenced[0]?.text?.includes("```sh"));
  });

  it("reads setext headings, and leaves a thematic break and a list's rule alone", () => {
    const markdown =
      "Field Notes\n===========\n\nIntro.\n\nMoths\nand lamps\n---------\n\nLuna moths gather.\n\n---\n\n- item\n---\n\nStill moths.";
    const views = viewsOf(convert("notes", Buffer.from(markdown), "text/markdown"));
    const at = (words: string) => views.find((v) => v.text?.includes(words))?.anchor;
    assert.deepEqual(at("Intro."), { section: ["Field Notes"] });
    assert.deepEqual(at("Luna moths"), { section: ["Field Notes", "Moths and lamps"] });
    assert.deepEqual(at("Still moths"), { section: ["Field Notes", "Moths and lamps"] });
  });

  it("finds headings in linear time on long runs of spaces and hashes", () => {
    const markdown = `#${" ".repeat(50_000)}x\n${"#".repeat(6)}${" #".repeat(25_000)}!\n`;
    const started = performance.now();
    viewsOf(convert("spaces", Buffer.from(markdown), "text/markdown"));
    assert.ok(performance.now() - started < 1000);
  });
});

describe("canonical documents", () => {
  it("anchors hits to the page that matched", async () => {
    const index = await open();
    const document = checkCanonical("report", await loadReport());
    await index.put({ id: "report", document, assetBytes: { a1: PNG_BASE64 } });
    const two = (await index.find({ words: "late frost blackened apricot blossoms" })).hits[0];
    assert.equal(two?.id, "report");
    assert.deepEqual(two.anchor, { page: 2 });
    const three = (await index.find({ words: "harvest yield table Gala Fuji tonnes" })).hits[0];
    assert.equal(three?.id, "report");
    assert.deepEqual(three.anchor, { page: 3 });
    const one = (await index.find({ words: "drip lines pressure regulators emitters" })).hits[0];
    assert.deepEqual(one?.anchor, { page: 1 });
  });

  it("makes an image view of an asset, anchored where the markdown names it", async () => {
    const document = checkCanonical("report", await loadReport());
    const bytes = new Uint8Array(Buffer.from(PNG_BASE64, "base64"));
    const withBytes = viewsOf(document, { a1: bytes }).filter((v) => v.kind === "image");
    assert.equal(withBytes.length, 1);
    assert.deepEqual(withBytes[0]?.anchor, { page: 2 });
    assert.deepEqual(withBytes[0]?.image, bytes);
    assert.equal(withBytes[0]?.sha256, PNG_SHA256);
    const hashOnly = viewsOf(document).filter((v) => v.kind === "image");
    assert.equal(hashOnly.length, 1);
    assert.equal(hashOnly[0]?.sha256, PNG_SHA256);
    assert.equal(hashOnly[0]?.image, undefined);
    assert.deepEqual(hashOnly[0]?.anchor, { page: 2 });
  });

  it("gives an asset named only by its sha256 the vector its image already has", async () => {
    const dir = await tempDir("anchored");
    dirs.push(dir);
    const store = new MemoryStore();
    const index = await LocalIndex.open({
      dir,
      embedder: new ScriptedEmbedder(),
      fields: FOLDER_FIELDS,
      store,
    });
    locals.push(index);
    const document = checkCanonical("report", await loadReport());
    const imageRow = async (id: string) =>
      (await store.query({ limit: 100 })).find((h) => h.row.id === id && h.row.viewKind === "image")
        ?.row;

    await index.put({ id: "bare-first", document });
    assert.deepEqual((await imageRow("bare-first"))?.vectors, {});

    await index.put({ id: "with-bytes", document, assetBytes: { a1: PNG_BASE64 } });
    await index.put({ id: "bare", document });
    const embedded = (await imageRow("with-bytes"))?.vectors.scripted;
    assert.ok(embedded);
    assert.deepEqual((await imageRow("bare"))?.vectors.scripted, embedded);
    assert.deepEqual((await imageRow("bare"))?.anchor, { page: 2 });
  });

  it("refuses bytes that do not match the asset's sha256", async () => {
    const document = checkCanonical("report", await loadReport());
    assert.throws(() => viewsOf(document, { a1: new Uint8Array([1, 2, 3]) }), invalid);
  });
});

describe("time-anchored views", () => {
  it("strips only WebVTT's cue tags and decodes its references, and keeps SRT text as written", () => {
    const vtt =
      "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n<v.loud Ana>R&amp;D <i>moved</i></v> <00:00:01.500><c.x>a &lt;b&gt;</c> <script>\n";
    const [cue] = viewsOf(convert("v", Buffer.from(vtt), "text/vtt"));
    assert.equal(cue?.text, "R&D moved a <b> <script>");
    const srt = "1\n00:00:01,000 --> 00:00:02,000\nif a < b and c > d, R&amp;D\n";
    const [line] = viewsOf(convert("s", Buffer.from(srt), "application/x-subrip"));
    assert.equal(line?.text, "if a < b and c > d, R&amp;D");
  });

  it("anchors a cue past one hour by its start and end seconds", async () => {
    const index = await open();
    await index.put({ id: "talk", file: fixture("talk.vtt") });
    const hit = (await index.find({ words: "swarm departed toward lighthouse" })).hits[0];
    assert.equal(hit?.id, "talk");
    assert.equal(hit.media, "transcript");
    assert.deepEqual(hit.anchor, { startS: 3723.5, endS: 3727 });
  });

  it("reads SRT text given as bytes", async () => {
    const index = await open();
    const srt =
      "1\n00:00:01,000 --> 00:00:03,000\nKestrels circle the quarry.\n\n2\n00:00:05,250 --> 00:00:08,750\nMarmots whistle near the glacier.\n";
    await index.put({
      id: "clip",
      bytes: Buffer.from(srt).toString("base64"),
      mediaType: "application/x-subrip",
    });
    const hit = (await index.find({ words: "marmots whistle glacier" })).hits[0];
    assert.equal(hit?.id, "clip");
    assert.equal(hit.media, "transcript");
    assert.deepEqual(hit.anchor, { startS: 5.25, endS: 8.75 });
  });
});

describe("spreadsheet views", () => {
  it("anchors a hit to its row and makes one text view per record", async () => {
    const index = await open();
    await index.put({ id: "inventory", file: fixture("inventory.csv") });
    const hit = (await index.find({ words: "linen apron faded indigo stripes" })).hits[0];
    assert.equal(hit?.id, "inventory");
    assert.equal(hit.media, "text");
    assert.deepEqual(hit.anchor, { sheet: "inventory", range: "A4:C4" });
    const quoted = (await index.find({ words: "copper kettle dented serviceable" })).hits[0];
    assert.deepEqual(quoted?.anchor, { sheet: "inventory", range: "A2:C2" });

    const bytes = await readFile(fixture("inventory.csv"));
    const views = viewsOf(convert("inventory", bytes, "text/csv"));
    assert.equal(views.length, 6);
    assert.ok(views.every((v) => v.kind === "text"));
    assert.equal(views[0]?.text, "sku: A100\nitem: copper kettle\nnotes: dented, but serviceable");
    assert.deepEqual(
      views.map((v) => v.anchor),
      [2, 3, 4, 5, 6, 7].map((n) => ({ sheet: "inventory", range: `A${n}:C${n}` })),
    );
  });

  it("numbers rows past a blank line as the sheet does, and names the sheet by the id", () => {
    const views = viewsOf(convert("stock-1", Buffer.from("a,b\n1,2\n\n3,4\n"), "text/csv"));
    assert.deepEqual(
      views.map((v) => [v.text, v.anchor]),
      [
        ["a: 1\nb: 2", { sheet: "stock-1", range: "A2:B2" }],
        ["a: 3\nb: 4", { sheet: "stock-1", range: "A4:B4" }],
      ],
    );
  });
});

describe("canonical document checks", () => {
  it("refuses a document that breaks the schema or its cross-references", async () => {
    const index = await open();
    const { producer: _producer, ...noProducer } = await loadReport();
    const report = await loadReport();
    const pastEnd = {
      ...report,
      segments: [{ start: 0, end: (report.markdown as string).length + 1, anchors: ["p1"] }],
    };
    const unknown = { ...report, segments: [{ start: 0, end: 5, anchors: ["p9"] }] };
    for (const document of [noProducer, pastEnd, unknown]) {
      await assert.rejects(
        index.put({ id: "bad", document: document as never, assetBytes: { a1: PNG_BASE64 } }),
        invalid,
      );
    }
    assert.equal((await index.status()).documents, 0);
  });

  it("defines none of the format's types and links where it is defined", async () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const files = (await readdir(src, { recursive: true })).filter((f) => f.endsWith(".ts"));
    assert.ok(files.length > 10);
    for (const f of files) {
      const text = await readFile(join(src, f), "utf8");
      assert.doesNotMatch(
        text,
        /(interface|type) (CanonicalDocument|Segment)\b|canonicalDocumentSchema\s*=/,
        f,
      );
    }
    assert.match(
      await readFile(join(src, "canonical.ts"), "utf8"),
      /import \{ canonicalDocumentSchema \} from "@clockgrove\/groveconvert"/,
    );
    assert.match(
      await readFile(new URL("../docs/documents.md", import.meta.url), "utf8"),
      /\]\(https:\/\/github\.com\/clockgrove\/groveconvert\)/,
    );
  });
});
