import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import { syncSource } from "../../src/sync-source.ts";
import { cutDocument, documentWarnings } from "../../src/cut.ts";
import { FOLDER_FIELDS, folderSource } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { momentOf } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function open() {
  const dir = await tempDir("attachments");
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

const eml = (parts: string[]) =>
  [
    "From: a@example.com",
    "Subject: Parts order",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain",
    "",
    "Please confirm the order.",
    ...parts,
    "--b--",
    "",
  ].join("\r\n");

const attach = (type: string, name: string, body: string[]) => [
  "--b",
  `Content-Type: ${type}; name="${name}"`,
  `Content-Disposition: attachment; filename="${name}"`,
  "",
  ...body,
];

const csvEmail = eml(attach("text/csv", "parts.csv", ["part,note", "windmill,zirconium"]));

const search = async (index: LocalIndex, words: string) =>
  (await index.find({ words, mode: "keyword", passages: 10 })).hits;

describe("the text of an email's attachments", () => {
  it("is found in a folder, anchored with the attachment's name", async () => {
    const root = await tempDir("attachments-folder");
    dirs.push(root);
    await writeFile(join(root, "order.eml"), csvEmail);
    const index = await open();
    await syncSource(index, folderSource(root));
    const hits = await search(index, "windmill zirconium");
    assert.deepEqual(
      hits.map((h) => h.id),
      ["order.eml"],
    );
    assert.ok(hits[0]!.passages?.some((p) => p.anchor?.attachment?.[0] === "parts.csv"));
    assert.equal((await search(index, "confirm order"))[0]?.id, "order.eml");
  });

  it("is found in an email put as bytes", async () => {
    const index = await open();
    await index.put({
      id: "m",
      bytes: Buffer.from(csvEmail).toString("base64"),
      mediaType: "message/rfc822",
    });
    const hit = (await search(index, "windmill zirconium"))[0];
    assert.equal(hit?.id, "m");
    assert.deepEqual(hit.passages?.[0]?.anchor?.attachment, ["parts.csv"]);
  });

  it("lists every name of a nested attachment, outermost first", async () => {
    const inner = [
      "From: b@example.com",
      "Subject: Inner",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="c"',
      "",
      "--c",
      "Content-Type: text/plain",
      "",
      "Forwarded.",
      "--c",
      'Content-Type: text/csv; name="deep.csv"',
      'Content-Disposition: attachment; filename="deep.csv"',
      "",
      "k,v",
      "quincunx,molybdenum",
      "--c--",
      "",
    ].join("\r\n");
    const outer = eml(attach("message/rfc822", "forward.eml", inner.split("\r\n")));
    const index = await open();
    await index.put({
      id: "n",
      bytes: Buffer.from(outer).toString("base64"),
      mediaType: "message/rfc822",
    });
    const hit = (await search(index, "quincunx molybdenum"))[0];
    assert.equal(hit?.id, "n");
    assert.deepEqual(hit.passages?.[0]?.anchor?.attachment, ["forward.eml", "deep.csv"]);
  });
});

it("reads an attachment anchor as its names, then its place", () => {
  assert.equal(
    momentOf({ section: [], attachment: ["a.zip", "report.pdf"] }),
    "in a.zip › report.pdf",
  );
  assert.equal(momentOf({ page: 2, attachment: ["report.pdf"] }), "in report.pdf, page 2");
});

const doc = (markdown: string, extra: Partial<CanonicalDocument> = {}): CanonicalDocument =>
  ({
    markdown,
    metadata: {},
    anchors: [],
    segments: [],
    assets: [],
    warnings: [],
    producer: { name: "test", version: "0" },
    ...extra,
  }) as CanonicalDocument;

describe("cutting a document with attachments", () => {
  const inner = doc("Inner words about quincunx.", {
    asset: "x2",
    warnings: [{ code: "w", message: "odd" }] as CanonicalDocument["warnings"],
  });
  const child = doc("Attached words about windmill.", { asset: "x1", children: [inner] });
  const email = doc("Body words.", {
    assets: [
      { id: "x1", name: "parts.txt", mediaType: "text/plain" },
    ] as CanonicalDocument["assets"],
    children: [child],
  });

  it("names each attachment's views by its path", () => {
    const { views } = cutDocument(email, "mail");
    assert.deepEqual(
      views.map((v) => v.view),
      ["m0", "a0/m0", "a0.0/m0"],
    );
    assert.deepEqual(views[1]!.anchor, { section: [], attachment: ["parts.txt"] });
    assert.deepEqual(views[2]!.anchor, { section: [], attachment: ["parts.txt", "attachment 1"] });
    assert.ok(views[1]!.context?.includes("parts.txt"));
  });

  it("does not cut the members of an archive", () => {
    const zip = doc("parts.zip", {
      producer: { name: "test", version: "0", converter: "archive@1" },
      children: [child],
    } as Partial<CanonicalDocument>);
    assert.deepEqual(
      cutDocument(zip, "z").views.map((v) => v.view),
      ["m0"],
    );
    assert.deepEqual(documentWarnings({ ...zip, children: [inner] }), []);
  });

  it("collects the warnings of the attachments, naming them", () => {
    assert.deepEqual(documentWarnings(email), [
      { code: "w", message: 'In attachment "parts.txt › attachment 1": odd' },
    ]);
  });
});
