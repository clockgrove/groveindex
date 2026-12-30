import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, describe, it } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { fetchPublicImage, fromFormat, isPublicAddress } from "../../src/formats.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const fixture = async (name: string): Promise<unknown> =>
  JSON.parse(await readFile(new URL(`../fixtures/formats/${name}`, import.meta.url), "utf8"));

const dirs: string[] = [];
const locals: LocalIndex[] = [];
after(async () => {
  for (const l of locals) await l.close();
  await cleanup(...dirs);
});

async function open() {
  const dir = await tempDir("formats");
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

const fetched: string[] = [];
const fetchScreenshot = async (url: string) => {
  fetched.push(url);
  return Buffer.concat([Buffer.from(PNG, "base64"), Buffer.from(url)]).toString("base64");
};

const invalid = (text?: string) => (e: unknown) => {
  assert.ok(e instanceof GroveIndexError, String(e));
  assert.equal(e.code, "invalid_input");
  if (text !== undefined) assert.ok(e.message.includes(text), e.message);
  return true;
};

describe("firecrawl", () => {
  it("maps a scrape result to one document with every field and an image view", async () => {
    const docs = await fromFormat("firecrawl", await fixture("firecrawl-scrape.json"), {
      fetchScreenshot,
    });
    assert.equal(docs.length, 1);
    const d = docs[0];
    assert.equal(d?.id, "https://example.com/lighthouse");
    assert.equal(d?.uri, "https://example.com/lighthouse");
    assert.equal(d?.sourceUri, "https://example.com/lighthouse");
    assert.equal(d?.via, "firecrawl");
    assert.match(d?.markdown ?? "", /lantern room/);
    assert.deepEqual(d?.fields, {
      title: "Lighthouse maintenance",
      description: "How a lantern room is kept clean",
      language: "en",
      statusCode: 200,
      etag: '"abc123"',
      contentType: "text/html; charset=utf-8",
    });
    assert.equal(d?.screenshot, PNG);
    assert.deepEqual(d?.metadata?.links, ["https://example.com/lighthouse/history"]);
    assert.match(String(d?.metadata?.html), /<h1>/);
    assert.equal(d?.metadata?.keywords, "lighthouse, lantern");
  });

  it("maps a crawl's pages with the id fallbacks, an array title and a fetched screenshot", async () => {
    fetched.length = 0;
    const crawl = await fixture("firecrawl-crawl.json");
    const docs = await fromFormat("firecrawl", crawl, { fetchScreenshot });
    assert.deepEqual(
      docs.map((d) => d.id),
      ["https://example.com/quarry", "https://example.com/tides", "https://example.com/orchard"],
    );
    assert.deepEqual(fetched, ["https://storage.example.com/shot.png"]);
    assert.equal(
      docs[0]?.screenshot,
      await fetchScreenshot("https://storage.example.com/shot.png"),
    );
    assert.equal(docs[1]?.screenshot, undefined);
    assert.equal(docs[1]?.fields?.title, "Tidal calendar");
    assert.equal(docs[2]?.fields?.statusCode, 404);
    assert.equal(docs[2]?.fields?.language, "fr");
    assert.equal(docs[2]?.metadata?.summary, "Pruning guide");
    const same = await fromFormat(
      "firecrawl",
      { content: [{ type: "text", text: JSON.stringify(crawl) }] },
      { fetchScreenshot },
    );
    assert.deepEqual(same, docs);
  });

  it("nests a page key that collides with a metadata key under page", async () => {
    const [d] = await fromFormat("firecrawl", {
      markdown: "x",
      title: "outer",
      metadata: { url: "https://example.com/c", title: "inner" },
    });
    assert.deepEqual(d?.metadata?.page, { title: "outer" });
    assert.equal(d?.metadata?.title, "inner");
  });

  it("keeps every page of a crawl whose pages share one canonicalUrl, each its own document", async () => {
    const page = (n: number, url: string, sourceURL: string) => ({
      markdown: `Ferry page ${n} lists sailing ${n}.`,
      metadata: { canonicalUrl: "https://example.com/ferry", url, sourceURL, title: `Ferry ${n}` },
    });
    const docs = await fromFormat("firecrawl", {
      status: "completed",
      data: [
        page(1, "https://example.com/ferry", "https://example.com/ferry"),
        page(2, "https://example.com/ferry?page=2", "https://example.com/ferry?page=2&utm=1"),
        page(3, "https://example.com/ferry", "https://example.com/ferry?utm=1"),
        page(4, "https://example.com/ferry", "https://example.com/ferry"),
      ],
    });
    assert.deepEqual(
      docs.map((d) => [d.id, d.uri]),
      [
        ["https://example.com/ferry", "https://example.com/ferry"],
        ["https://example.com/ferry?page=2", "https://example.com/ferry?page=2"],
        ["https://example.com/ferry?utm=1", "https://example.com/ferry?utm=1"],
        ["https://example.com/ferry#page-2", "https://example.com/ferry"],
      ],
    );
    const index = await open();
    const result = await index.put(docs);
    assert.equal(result.writtenIds.length, 4);
    const hits = await index.find({ words: "ferry sailing", limit: 10 });
    assert.equal(new Set(hits.hits.map((h) => h.id)).size, 4);
  });

  it("puts the documents into an index, found by words, with fields and a screenshot view", async () => {
    const index = await open();
    const docs = [
      ...(await fromFormat("firecrawl", await fixture("firecrawl-scrape.json"), {
        fetchScreenshot,
      })),
      ...(await fromFormat("firecrawl", await fixture("firecrawl-crawl.json"), {
        fetchScreenshot,
      })),
    ];
    const result = await index.put(docs);
    assert.equal(result.writtenIds.length, 4);
    assert.equal(result.embeddedImages, 2);
    for (const [words, id] of [
      ["lantern room cleaned", "https://example.com/lighthouse"],
      ["granite quarry tours", "https://example.com/quarry"],
      ["tidal calendar high water", "https://example.com/tides"],
      ["orchard pruning winter", "https://example.com/orchard"],
    ] as const) {
      const hit = (await index.find({ words })).hits[0];
      assert.equal(hit?.id, id);
      assert.equal(hit?.uri, id);
      assert.equal(hit?.fields.statusCode !== undefined, true);
    }
    const hit = (await index.find({ words: "lantern room cleaned" })).hits[0];
    assert.equal(hit?.fields.title, "Lighthouse maintenance");
    assert.equal(hit?.fields.etag, '"abc123"');
    assert.equal(hit?.fields.contentType, "text/html; charset=utf-8");
    assert.equal(hit?.fields.language, "en");
    assert.equal(hit?.fields.description, "How a lantern room is kept clean");
  });

  it("refuses an unrecognized shape, a page without an address and an unknown format", async () => {
    await assert.rejects(fromFormat("firecrawl", { nope: 1 }), invalid("Unrecognized firecrawl"));
    await assert.rejects(
      fromFormat("firecrawl", [
        { markdown: "a", metadata: { url: "https://example.com/a" } },
        { markdown: "b" },
      ]),
      invalid("page 1"),
    );
    await assert.rejects(fromFormat("nope" as never, {}), invalid("Unknown format"));
  });
});

describe("workiq", () => {
  it("maps retrieve results with the sensitivity label as a field", async () => {
    const docs = await fromFormat("workiq", await fixture("workiq-retrieve.json"));
    assert.deepEqual(
      docs.map((d) => [d.id, d.uri, d.fields]),
      [
        [
          "item-001",
          "https://contoso.example.com/sites/ops/plan.docx",
          { sensitivityLabel: "General", title: "Budget plan" },
        ],
        [
          "item-002",
          "https://contoso.example.com/sites/ops/roster.docx",
          { sensitivityLabel: "Highly Confidential", title: "Staff roster" },
        ],
      ],
    );
    assert.equal(docs[0]?.via, "workiq");
    assert.equal(docs[0]?.metadata?.lastModifiedDateTime, "2026-01-05T09:30:00Z");
    assert.equal(
      (docs[1]?.metadata?.sensitivityLabel as { name: string } | undefined)?.name,
      "Highly Confidential",
    );
    // The hit's other text key and the retrieval wrapper's keys are kept, not dropped.
    assert.equal(docs[1]?.markdown, "The night shift roster rotates every fortnight.");
    assert.equal(docs[1]?.metadata?.content, "Roster summary: nights rotate.");
    assert.equal(docs[1]?.metadata?.markdown, undefined);
    // The first hit carries no label of its own; the tool result's `_meta.sensitivityLabel` is
    // its field, and the tool result's `_meta` is kept.
    assert.deepEqual(docs[0]?.metadata?._meta, { sensitivityLabel: "General" });
    assert.equal(docs[0]?.metadata?.sensitivityLabel, undefined);
    assert.deepEqual(docs[0]?.metadata?.retrieval, {
      markdown: "Two documents match: the budget plan [1] and the staff roster [2].",
      resultCount: 2,
    });
  });

  it("keeps a text key that did not become the text, and a list under results", async () => {
    const [d] = await fromFormat("workiq", {
      results: [{ id: "a", content: "first words", text: "second words", retrieval: "x" }],
      resultCount: 1,
    });
    assert.equal(d?.markdown, "first words");
    assert.equal(d?.metadata?.text, "second words");
    assert.equal(d?.metadata?.content, undefined);
    assert.equal(d?.metadata?.retrieval, "x");
    assert.deepEqual(d?.metadata?._retrieval, { resultCount: 1 });
  });

  it("maps a fetch_blob result as bytes", async () => {
    const [d] = await fromFormat("workiq", await fixture("workiq-fetch-blob.json"));
    assert.equal(d?.id, "notes.txt");
    assert.equal(d?.uri, "notes.txt");
    assert.equal(d?.mediaType, "text/plain");
    assert.equal(
      Buffer.from(d?.bytes ?? "", "base64").toString(),
      "Harbour inspection notes: the quay lights were replaced last week.",
    );
    assert.deepEqual(d?.fields, { contentType: "text/plain", sensitivityLabel: "Confidential" });
    assert.equal(d?.metadata?.base64Content, undefined);
  });

  it("puts retrieve and blob documents into an index, found by their words", async () => {
    const index = await open();
    const docs = [
      ...(await fromFormat("workiq", await fixture("workiq-retrieve.json"))),
      ...(await fromFormat("workiq", await fixture("workiq-fetch-blob.json"))),
    ];
    assert.equal((await index.put(docs)).writtenIds.length, 3);
    const roster = (await index.find({ words: "night shift roster" })).hits[0];
    assert.equal(roster?.id, "item-002");
    assert.equal(roster?.fields.sensitivityLabel, "Highly Confidential");
    assert.equal(roster?.fields.title, "Staff roster");
    const blob = (await index.find({ words: "harbour inspection quay lights" })).hits[0];
    assert.equal(blob?.id, "notes.txt");
    assert.equal(blob?.fields.sensitivityLabel, "Confidential");
    assert.equal(blob?.fields.contentType, "text/plain");
  });

  it("refuses a blob without a content type and a result without documents", async () => {
    await assert.rejects(
      fromFormat("workiq", { structuredContent: { base64Content: "aGk=", blobName: "a.txt" } }),
      invalid("contentType"),
    );
    await assert.rejects(fromFormat("workiq", { structuredContent: { results: [] } }), invalid());
  });

  it("refuses a retrieve hit without text, naming it", async () => {
    await assert.rejects(
      fromFormat("workiq", {
        structuredContent: { retrievalHits: [{ entityId: "empty-1", snippet: "Harbour" }] },
      }),
      invalid("empty-1"),
    );
  });
});

describe("fetchPublicImage", () => {
  it("refuses anything but a public https address before any network", async () => {
    const lookup = async () => [{ address: "10.1.2.3", family: 4 }];
    for (const url of [
      "http://example.com/x.png",
      "https://127.0.0.1/x.png",
      "https://localhost/x.png",
      "https://[::1]/",
      "https://10.0.0.1/",
      "https://[::ffff:192.168.0.1]/",
    ]) {
      await assert.rejects(fetchPublicImage(url, { lookup }), invalid("public https"));
    }
    await assert.rejects(
      fetchPublicImage("https://images.example.com/x.png", { lookup }),
      invalid("public https"),
    );
    await assert.rejects(
      fetchPublicImage("https://images.example.com/x.png", {
        lookup: async () => [
          { address: "8.8.8.8", family: 4 },
          { address: "169.254.169.254", family: 4 },
        ],
      }),
      invalid("public https"),
    );
  });

  it("classifies addresses", () => {
    for (const ip of [
      "8.8.8.8",
      "2606:4700::1111",
      "::ffff:8.8.8.8",
      "192.0.1.1",
      "198.20.0.1",
      "198.51.101.1",
      "203.0.114.1",
      "2001:4860::8888",
      "2001:2:1::1",
      "4000::1",
    ]) {
      assert.equal(isPublicAddress(ip), true, ip);
    }
    for (const ip of [
      "0.1.2.3",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.1.1",
      "172.16.0.1",
      "192.168.1.1",
      "224.0.0.1",
      "255.255.255.255",
      "240.0.0.1",
      "::",
      "::1",
      "fc00::1",
      "fd12::1",
      "192.0.0.1",
      "192.0.2.1",
      "198.18.0.1",
      "198.19.255.1",
      "198.51.100.1",
      "203.0.113.1",
      "::ffff:198.51.100.1",
      "64:ff9b::a00:1",
      "64:ff9b::808:808",
      "64:ff9b:1::1",
      "2002:a00:1::1",
      "2001:db8::1",
      "2001:0:4136:e378::1",
      "2001:2::1",
      "3fff::1",
      "3fff:fff::1",
      "5f00::1",
      "100::1",
      "fec0::1",
      "fe80::1",
      "ff02::1",
      "::ffff:10.0.0.1",
      "not an ip",
    ]) {
      assert.equal(isPublicAddress(ip), false, ip);
    }
  });
});
