import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { bestViewPerDocument, RRF_K, rrf } from "../src/find.ts";
import { GroveIndexError } from "../src/errors.ts";
import type { Hit, Row, StoredRow } from "../src/store.ts";
import { compareVersions } from "../src/where.ts";
import { cleanup, COLLECTION, fixtureRepo, openIndex, tempDir } from "./helpers/fixture.ts";
import { FIELDS, folderSource } from "./helpers/source.ts";

/** `<` and `>` order version fields ("2" before "10") and every other field as strings. */
const precedes = (field: string, a: string, b: string): boolean =>
  (FIELDS as Record<string, string>)[field] === "version" ? compareVersions(a, b) < 0 : a < b;
const valueOf = (row: StoredRow, field: string): string | undefined =>
  (field in row ? (row as unknown as Record<string, unknown>)[field] : row.fields[field]) as
    | string
    | undefined;
const isVersion = (field: string): boolean =>
  (FIELDS as Record<string, string>)[field] === "version";

describe("find over the LanceDB store", () => {
  let repo: string;
  let store: string;
  let opened: Awaited<ReturnType<typeof openIndex>>;
  before(async () => {
    repo = await fixtureRepo();
    store = await tempDir("store");
    opened = await openIndex(store, repo);
  });
  after(async () => {
    opened.index.close();
    await cleanup(repo, store);
  });

  it("fuses the image-vector, card-text-vector and full-text lists by RRF (k = 60)", async () => {
    const { index, embedder } = opened;
    const words = "red lantern";
    const result = await index.find({ words, limit: 10 });
    assert.equal(result.fresh, true);
    assert.ok(result.builtFrom?.head.match(/^[0-9a-f]{40}$/));

    // The three rankings, asked of the store directly.
    const [value] = await embedder.inner.embedTexts([words]);
    const filter = [{ field: "tree", op: "=" as const, value: index.tree }];
    const lists = await Promise.all([
      index.store.query({
        vector: { space: "scripted", value: value! },
        kinds: ["image"],
        filter,
        limit: 100,
      }),
      index.store.query({
        vector: { space: "scripted", value: value! },
        kinds: ["text"],
        filter,
        limit: 100,
      }),
      index.store.query({ text: words, filter, limit: 100 }),
    ]);
    assert.ok(
      lists.every((l) => l.length > 0),
      "each list ranks something",
    );
    // Each list cut to one row per document, then Σ 1 / (60 + rank); the view is the best-ranked one.
    const document = (h: Hit) => h.row.id;
    const expected = new Map<string, { score: number; best: number; view: string }>();
    for (const list of lists) {
      const seen = new Set<string>();
      let rank = 0;
      for (const h of list) {
        if (seen.has(document(h))) continue;
        seen.add(document(h));
        rank++;
        const had = expected.get(h.row.uri);
        const add = 1 / (RRF_K + rank);
        if (!had) expected.set(h.row.uri, { score: add, best: rank, view: h.row.view ?? "" });
        else {
          had.score += add;
          if (rank < had.best) Object.assign(had, { best: rank, view: h.row.view ?? "" });
        }
      }
    }
    const want = [...expected].sort(([a, x], [b, y]) => y.score - x.score || (a < b ? -1 : 1));
    assert.deepEqual(
      result.hits.map((h) => [h.uri, h.view, h.score]),
      want.map(([uri, w]) => [uri, w.view, w.score]),
    );
    assert.deepEqual(
      result.hits.map((h) => h.rank),
      result.hits.map((_, i) => i + 1),
    );

    // One row per document, at its best view: the multi-view document's red, glowing side view.
    const uris = result.hits.map((h) => h.uri);
    assert.equal(new Set(uris).size, uris.length);
    const turntable = result.hits.find((h) => h.uri === "doc://models/lantern-turntable");
    assert.equal(turntable?.view, "side");
    assert.equal(result.hits[0]?.uri, "doc://photos/lantern-porch");
    assert.equal(result.hits[0]?.fields.title, "Porch lantern");
    assert.deepEqual(result.hits[0]?.fields.tags, ["light", "prop"]);
  });

  it("filters return only matching rows for every allowed field", async () => {
    const { index } = opened;
    const items = await folderSource(repo).list();
    const all = await index.find({ limit: 100 });
    assert.equal(all.hits.length, items.length);
    const filterable = [
      ...Object.entries(FIELDS)
        .filter(([, t]) => t === "string" || t === "version")
        .map(([f]) => f),
      "id",
      "uri",
      "path",
      "view",
    ];
    for (const field of filterable) {
      // Each value a fixture row holds, plus one no row holds.
      const values = new Set<string>(["nothing-has-this"]);
      for (const h of all.hits) {
        const row = { ...h.fields, id: h.id, uri: h.uri, path: h.path, view: h.view };
        const v = (row as Record<string, unknown>)[field];
        if (typeof v === "string") values.add(v);
      }
      for (const value of values) {
        for (const op of ["=", "!=", "<", ">"] as const) {
          const { hits } = await index.find({ where: `${field}${op}${value}`, limit: 100 });
          const ordered = op === "<" || op === ">";
          const raw = await index.store.query({
            filter: [
              { field: "tree", op: "=", value: index.tree },
              ...(ordered && isVersion(field) ? [] : [{ field, op, value }]),
            ],
            limit: 1000,
          });
          if (ordered && isVersion(field)) {
            // The store compares strings; the expected rows are those on the asked side by version.
            const keep = raw.filter((r) => {
              const got = valueOf(r.row, field);
              return (
                got !== undefined &&
                (op === "<" ? precedes(field, got, value) : precedes(field, value, got))
              );
            });
            raw.splice(0, raw.length, ...keep);
          }
          for (const r of raw) {
            const got = valueOf(r.row, field);
            const ok =
              op === "="
                ? got === value
                : op === "!="
                  ? got !== value
                  : got !== undefined &&
                    (op === "<" ? precedes(field, got, value) : precedes(field, value, got));
            assert.ok(ok, `${field}${op}${value} returned ${String(got)}`);
          }
          // And every matching document is found.
          const want = new Set(raw.map((r) => r.row.uri));
          assert.deepEqual(new Set(hits.map((h) => h.uri)), want, `${field}${op}${value}`);
        }
      }
    }
    const tagged = await index.find({ where: "tags=light", limit: 100 });
    assert.deepEqual(tagged.hits.map((h) => h.uri).sort(), [
      "doc://models/lantern-turntable",
      "doc://photos/lantern-porch",
    ]);
    const both = await index.find({ where: ["tags=light", "kind=photo"], limit: 100 });
    assert.deepEqual(
      both.hits.map((h) => h.uri),
      ["doc://photos/lantern-porch"],
    );
  });

  it("refuses an unknown field before searching", async () => {
    for (const where of ["colour=red", "tree=x", "1=1", "kind; DROP TABLE rows=x"]) {
      await assert.rejects(
        opened.index.find({ where, limit: 5 }),
        (e) => e instanceof GroveIndexError && e.code === "invalid_input",
        where,
      );
    }
  });

  it("matches a value holding quotes or SQL keywords literally", async () => {
    const { index } = opened;
    const subject = COLLECTION["photos/quoted.png"]!.card!.subject as string;
    const exact = await index.find({ where: `subject=${subject}`, limit: 100 });
    assert.deepEqual(
      exact.hits.map((h) => h.uri),
      ["doc://photos/quoted"],
    );
    for (const where of [
      "title=x' OR '1'='1",
      "kind=photo' OR '1'='1",
      "state=x'); DROP TABLE rows; --",
      'kind="photo"',
      "kind=photo\\",
    ]) {
      const { hits } = await index.find({ where, limit: 100 });
      if (where.startsWith("title=")) {
        assert.deepEqual(
          hits.map((h) => h.uri),
          ["doc://photos/quoted"],
          where,
        );
      } else assert.deepEqual(hits, [], where);
    }
    const tag = await index.find({ where: "tags=o'brien", limit: 100 });
    assert.deepEqual(
      tag.hits.map((h) => h.uri),
      ["doc://photos/quoted"],
    );
    // The table is untouched.
    assert.equal((await index.find({ limit: 100 })).hits.length, Object.keys(COLLECTION).length);
  });
});

describe("SearchIndex.find orders version fields as versions", () => {
  let repo: string;
  let store: string;
  let opened: Awaited<ReturnType<typeof openIndex>>;
  const numbered = Array.from({ length: 10 }, (_, i) => String(i + 1));
  before(async () => {
    const files: Record<string, { caption: string; card: Record<string, unknown> }> = {};
    for (const b of numbered) files[`n-${b}.png`] = { caption: `crate ${b}`, card: { release: b } };
    repo = await fixtureRepo(files);
    store = await tempDir("store");
    opened = await openIndex(store, repo);
  });
  after(async () => {
    opened.index.close();
    await cleanup(repo, store);
  });

  const releases = async (where: string) =>
    (await opened.index.find({ where, limit: 50 })).hits
      .map((h) => h.fields.release as string)
      .sort(compareVersions);

  it("release<10 keeps every release from 1 to 9, with and without words", async () => {
    assert.deepEqual(await releases("release<10"), numbered.slice(0, 9));
    assert.deepEqual(await releases("release>9"), ["10"]);
    const worded = await opened.index.find({ words: "crate", where: "release<10", limit: 50 });
    assert.deepEqual(
      worded.hits.map((h) => h.fields.release as string).sort(compareVersions),
      numbered.slice(0, 9),
    );
  });

  it("other fields keep string order", async () => {
    // "n-10.png" sorts before "n-2.png" as a string.
    const { hits } = await opened.index.find({ where: "path<n-2.png", limit: 50 });
    assert.deepEqual(hits.map((h) => h.path).sort(), ["n-1.png", "n-10.png"]);
  });
});

describe("one view per document", () => {
  const view = (name: string, viewKind: Row["viewKind"], anchor?: Row["anchor"]): Row => ({
    key: `t:doc.md#${name}`,
    tree: "t",
    id: "doc",
    uri: "file:///doc.md",
    path: "doc.md",
    sha256: "0",
    view: name,
    viewKind,
    ...(anchor ? { anchor } : {}),
    fields: {},
    vectors: {},
  });
  const hit = (row: Row, score = 1): Hit => ({ row, score });
  const image = view("i0", "image", { page: 2 });
  const page = view("m2", "text", { page: 3 });

  it("answers at a text view that ties an image view's rank", () => {
    const [fused] = rrf([[hit(image)], [hit(page)]]);
    assert.equal(fused?.row.view, "m2");
  });

  it("keeps an image view that outranks the text view", () => {
    const other = { ...view("m0", "text", { page: 1 }), id: "other", key: "t:o.md#m0" };
    const [fused] = rrf([[hit(image)], [hit(other), hit(page)]]);
    assert.equal(fused?.row.view, "i0");
  });

  it("answers at the record view over the document's text row at equal score", () => {
    const text = view("#text", "text");
    const record = view("r0", "text", { fragment: "r0" });
    assert.equal(bestViewPerDocument([hit(text), hit(record)])[0]?.row.view, "r0");
    assert.equal(bestViewPerDocument([hit(text, 2), hit(record, 1)])[0]?.row.view, "#text");
  });
});
