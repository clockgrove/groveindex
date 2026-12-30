import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { IndexHit } from "../../src/contract/find.ts";
import { syncSource } from "../../src/sync-source.ts";
import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import { LocalIndex } from "../../src/local.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { LoadedView, Source, SourceDocument } from "../../src/source.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const DIMENSION = 256;
const HOSTED_ID = "openai/openai/text-embedding-3-large";
const QUERY = "how do I repair a flat tyre on a green bicycle";

/** The hosted model's meaning: each word belongs to a concept, and a concept is one direction. */
const CONCEPTS: Record<string, string[]> = {
  fix: ["repair", "patch", "mend", "fix"],
  tube: ["tyre", "tire", "tube", "punctured", "puncture", "flat"],
  pump: ["pump", "inflate"],
  garden: ["gardening", "soil", "compost", "mulch", "hedges"],
  bell: ["bell", "chime", "ring"],
};
const OTHER = Object.keys(CONCEPTS).length;

function meaning(text: string): number[] {
  const v: number[] = new Array(DIMENSION).fill(0);
  const names = Object.keys(CONCEPTS);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    const at = names.findIndex((n) => CONCEPTS[n]?.includes(word));
    if (at >= 0) v[at] = (v[at] ?? 0) + 1;
  }
  if (Math.hypot(...v) === 0) v[OTHER] = 1;
  const norm = Math.hypot(...v);
  return v.map((x) => x / norm);
}

/** An OpenAI embeddings endpoint, scripted: answers in the vendor's response shape and records each request. */
function scriptedVendor() {
  const requests: { url: string; inputs: unknown[] }[] = [];
  const fn: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : undefined;
    const url = req ? req.url : String(input);
    const raw = init?.body ?? (req ? await req.text() : "{}");
    const body = JSON.parse(String(raw)) as { input: unknown; model: string };
    const inputs = Array.isArray(body.input) ? body.input : [body.input];
    requests.push({ url, inputs });
    const tokens = inputs.reduce<number>((n, t) => n + String(t).split(/\s+/).length, 0);
    return new Response(
      JSON.stringify({
        object: "list",
        data: inputs.map((t, index) => ({
          object: "embedding",
          index,
          embedding: meaning(String(t)),
        })),
        model: body.model,
        usage: { prompt_tokens: tokens, total_tokens: tokens },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };
  const asking = (text: string) => requests.filter((r) => r.inputs.includes(text));
  return { requests, fn, asking };
}

const SEGMENTS: Record<string, string[]> = {
  workshop: [
    "welcome to this evening workshop on looking after a bicycle",
    "patch the punctured inner tube, then pump it back up",
    "finally we oil the chain and tighten the saddle",
  ],
  carving: ["how do I carve a spoon from green wood"],
  rim: ["mend the buckled rim"],
  chain: ["fix the slipping chain"],
  jacket: ["patch the torn jacket"],
  chimes: ["the bell will chime at noon, then ring again at dusk"],
};

const IMAGE_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

function fixtureSource(): Source {
  const docs: SourceDocument[] = [
    ...Object.keys(SEGMENTS).map((id) => ({
      id,
      uri: `doc://${id}`,
      path: `${id}.vtt`,
      version: "1",
      fields: {},
    })),
    { id: "photo", uri: "doc://photo", path: "photo.png", version: "1", fields: {} },
  ];
  return {
    async list() {
      return docs;
    },
    async load(doc) {
      if (doc.id === "photo")
        return { bytes: IMAGE_BYTES, views: [{ view: "", image: IMAGE_BYTES }] };
      const views: LoadedView[] = (SEGMENTS[doc.id] ?? []).map((text, i) => ({
        view: `seg${i + 1}`,
        kind: "transcript",
        anchor: { startS: i * 30, endS: (i + 1) * 30 },
        text,
      }));
      return { bytes: new TextEncoder().encode(doc.id), views };
    },
  };
}

const rrfSum = (hit: IndexHit): number => hit.signals.reduce((n, s) => n + 1 / (60 + s.rank), 0);

describe("a hosted text space beside a local image-text space", () => {
  let dir: string;
  let index: LocalIndex;
  const store = new MemoryStore();
  const vendor = scriptedVendor();

  before(async () => {
    dir = await tempDir("text-space");
    const hosted = hostedEmbedder({
      route: "openai",
      retention: "provider-terms",
      vendor: "openai",
      model: "text-embedding-3-large",
      dimension: 256,
      key: { keyEnv: "TEXT_SPACE_KEY" },
      env: { TEXT_SPACE_KEY: "sk-test" },
      fetch: vendor.fn,
    });
    index = await LocalIndex.open({
      dir,
      collection: "c",
      embedder: new ScriptedEmbedder(),
      spaces: [hosted],
      fields: {},
      store,
    });
    await syncSource(index, fixtureSource());
  });
  after(async () => {
    await index.close();
    await cleanup(dir);
  });

  it("holds both spaces; text and transcript views go to the text space, images stay in theirs", async () => {
    const d = await index.describe();
    assert.deepEqual(
      d.spaces.map((s) => [s.id, s.inputs]),
      [
        ["scripted", ["image", "text"]],
        [HOSTED_ID, ["text"]],
      ],
    );

    const rows = (await store.query({ vectors: true, limit: Number.MAX_SAFE_INTEGER })).map(
      (h) => h.row,
    );
    const images = rows.filter((r) => r.viewKind === "image");
    const texts = rows.filter((r) => r.viewKind === "transcript" || r.viewKind === "text");
    assert.equal(images.length, 1);
    assert.ok(texts.length >= 6);
    for (const r of images) {
      assert.ok(r.vectors?.scripted, "an image has a vector in the local space");
      assert.equal(r.vectors?.[HOSTED_ID], undefined);
    }
    for (const r of texts) {
      assert.equal(r.vectors?.[HOSTED_ID]?.length, DIMENSION, `${r.id}/${r.view}`);
    }

    assert.ok(vendor.requests.length > 0);
    const sent = vendor.requests.flatMap((r) => r.inputs);
    for (const input of sent) assert.equal(typeof input, "string");
    for (const text of Object.values(SEGMENTS).flat())
      assert.ok(
        sent.some(
          (input) =>
            typeof input === "string" &&
            /\S/.test(input.split(`\n${text}`)[0]!) &&
            input.endsWith(`\n${text}`),
        ),
        "a passage is sent with its title and headings",
      );
  });

  it("sends the query to the hosted space unless the request says not to", async () => {
    const before = vendor.asking(QUERY).length;
    const plain = await index.find({ words: QUERY, embedQuery: false });
    assert.equal(vendor.asking(QUERY).length, before);
    assert.deepEqual(plain.spacesLeftOut, [{ space: HOSTED_ID, input: "words", reason: "query" }]);
    for (const h of plain.hits) {
      for (const s of h.signals) assert.notEqual(s.space, HOSTED_ID);
    }
    assert.ok(plain.hits.some((h) => h.signals.some((s) => s.signal === "words-fulltext")));

    const asked = await index.find({ words: QUERY, embedQuery: true });
    assert.equal(vendor.asking(QUERY).length, before + 1);
    const signals = asked.hits.flatMap((h) => h.signals);
    assert.ok(signals.some((s) => s.signal === "words-text" && s.space === HOSTED_ID));
    assert.ok(signals.some((s) => s.signal === "words-text" && s.space === "scripted"));
    assert.ok(signals.some((s) => s.signal === "words-image" && s.space === "scripted"));
    assert.ok(signals.some((s) => s.signal === "words-fulltext"));

    const top = asked.hits[0] as IndexHit;
    assert.ok(top.score > rrfSum(top) && top.score <= 1);
  });

  it("ranks the segment that shares no word with the query first; full text alone does not", async () => {
    const segment = SEGMENTS.workshop?.[1] as string;
    const queryWords = new Set(QUERY.toLowerCase().match(/[a-z]+/g));
    for (const w of segment.toLowerCase().match(/[a-z]+/g) ?? []) assert.ok(!queryWords.has(w), w);

    const r = await index.find({ words: QUERY, embedQuery: true });
    const best = r.hits[0] as IndexHit;
    assert.equal(best.id, "workshop");
    assert.equal(best.view, "seg2");
    assert.equal(best.media, "transcript");
    assert.deepEqual(best.anchor, { startS: 30, endS: 60 });
    const hosted = best.signals.find((s) => s.signal === "words-text" && s.space === HOSTED_ID);
    assert.equal(hosted?.rank, 1);
    // Another segment of the document shares one word ("bicycle") with the query, so full text ranks it below the decoy.
    const fulltext = best.signals.find((s) => s.signal === "words-fulltext");
    assert.ok((fulltext?.rank ?? 0) > 1);

    const fulltextFirst = r.hits.find((h) =>
      h.signals.some((s) => s.signal === "words-fulltext" && s.rank === 1),
    );
    assert.equal(fulltextFirst?.id, "carving");

    const alone = await index.find({ words: QUERY, embedQuery: false });
    assert.equal(alone.hits[0]?.id, "carving");
    assert.notEqual(alone.hits[0]?.id, "workshop");
  });
});
