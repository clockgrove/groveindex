import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  attribution,
  buildManifest,
  downloadUrl,
  resolveImages,
  resolvedFrom,
  type Resolved,
  type Sources,
} from "../../bench/build-manifest.ts";
import { buildFixtureManifest, fixtureSource } from "../../bench/fixture.ts";
import {
  checkManifest,
  KINDS,
  libraryProblems,
  readManifest,
  type Kind,
  type Manifest,
} from "../../bench/manifest.ts";
import { USER_AGENT } from "../../bench/fetch.ts";
import { LicenceRefused } from "../../bench/media/build-manifest.ts";
import { WRITTEN_QUERIES } from "../../bench/queries.ts";

const fixtureUrl = new URL("../../bench/fixture/manifest.json", import.meta.url);
const realUrl = new URL("../../bench/manifest.json", import.meta.url);
const sourcesUrl = new URL("../../bench/sources.json", import.meta.url);
const attributionUrl = new URL("../../bench/ATTRIBUTION.md", import.meta.url);

describe("manifest checks", () => {
  it("accepts the committed fixture and keeps it in step with its builder", async () => {
    const fixture = await readManifest(fixtureUrl);
    assert.deepEqual(checkManifest(fixture), []);
    const built = buildFixtureManifest();
    assert.deepEqual(
      fixture.images.map((i) => [i.id, i.sha256, i.file]),
      built.images.map((i) => [i.id, i.sha256, i.file]),
    );
    assert.deepEqual(fixture.labels, built.labels);
    assert.deepEqual(fixture.strata, built.strata);
    assert.deepEqual(
      fixture.writtenQueries.map((q) => [q.id, q.kind, q.text]),
      built.writtenQueries.map((q) => [q.id, q.kind, q.text]),
    );
    assert.equal(fixture.images.length, 24);
    for (const kind of KINDS) assert.equal(fixture.labels.filter((l) => l.kind === kind).length, 4);
    for (const i of fixture.images) {
      const bytes = await fixtureSource().bytes(i);
      assert.equal(bytes.length > 0, true);
    }
  });

  it("fails when a label, look query, written query or pair names no image", async () => {
    for (const edit of [
      (m: Manifest) => m.labels.push({ image: "nope", kind: "photo", group: "birds" }),
      (m: Manifest) => m.lookQueries.push("nope"),
      (m: Manifest) =>
        m.writtenQueries.push({ id: "w", kind: "photo", text: "x", candidates: ["nope"] }),
    ]) {
      const m = await readManifest(fixtureUrl);
      edit(m);
      assert.match(checkManifest(m).join("\n"), /nope/);
    }
  });

  it("fails when a kind or group has no image or a label is not a stratum", async () => {
    const m = await readManifest(fixtureUrl);
    m.strata.groups.push("group-z");
    m.strata.kinds = m.strata.kinds.filter((k) => k !== "icon");
    const problems = checkManifest(m).join("\n");
    assert.match(problems, /group group-z has no image/);
    assert.match(problems, /kind icon is not a stratum/);
    const lone = await readManifest(fixtureUrl);
    lone.labels = lone.labels.filter((l) => l.kind !== "icon");
    lone.images = lone.images.filter((i) => lone.labels.some((l) => l.image === i.id));
    assert.match(checkManifest(lone).join("\n"), /kind icon has no image/);
  });

  it("fails on a licence that is not CC0 or CC BY, a link that is not https or a query of no kind", async () => {
    const m = await readManifest(fixtureUrl);
    (m.images[0] as { license: string }).license = "CC BY-SA";
    m.images[1]!.licenseUrl = "http://example.invalid/licence";
    m.images[2]!.landingUrl = "";
    (m.writtenQueries[0] as { kind: string }).kind = "sticker";
    const problems = checkManifest(m).join("\n");
    assert.match(problems, /fx-01: licence CC BY-SA is neither CC0 nor CC BY/);
    assert.match(problems, /fx-02: licenseUrl must be https/);
    assert.match(problems, /fx-03: landingUrl must be https/);
    assert.match(problems, /written query wq-1: kind sticker is not a known kind/);
  });

  it("accepts a card text that says its image's file stem", async () => {
    const m = await readManifest(fixtureUrl);
    const first = m.images[0]!;
    first.file = "Bear.png";
    (first.card as { text: string }).text = "A brown bear.";
    assert.doesNotMatch(checkManifest(m).join("\n"), /stem/);
  });

  it("fails on a judgement that is not of a candidate, names no prompt or is not a probability", async () => {
    const m = await readManifest(fixtureUrl);
    const q = m.writtenQueries[0]!;
    const j = q.judgements![0]!;
    q.judgements!.push({ ...j, image: "fx-20", prompt: "nope", probability: 2 });
    q.candidates = q.candidates!.filter((c) => c !== "fx-20");
    const problems = checkManifest(m).join("\n");
    assert.match(problems, /fx-20 is judged but not a candidate/);
    assert.match(problems, /unknown prompt/);
    assert.match(problems, /not in 0\.\.1/);
  });

  it("records which texts a person spot-checked", async () => {
    const m = await readManifest(fixtureUrl);
    const checked = m.images.filter((i) => i.card?.spotCheck).map((i) => i.id);
    assert.deepEqual(checked, ["fx-01", "fx-09"]);
    const judged = m.writtenQueries.flatMap((q) => q.judgements ?? []);
    assert.equal(judged.filter((j) => j.spotCheck?.by === "fixture").length, 2);
  });
});

describe("library rules", () => {
  const library = (counts: Partial<Record<Kind, number>>): Manifest => {
    const m = buildFixtureManifest();
    m.images = [];
    m.labels = [];
    for (const kind of KINDS)
      for (let n = 0; n < (counts[kind] ?? 0); n++) {
        const image = { ...buildFixtureManifest().images[0]!, id: `${kind}-${n}` };
        m.images.push(image);
        m.labels.push({ image: image.id, kind, group: `${kind}-${n % 10}` });
      }
    return m;
  };
  const even = {
    photo: 55,
    screenshot: 55,
    diagram: 55,
    illustration: 55,
    icon: 55,
    "pixel-art": 45,
  };

  it("accepts 300 images of six kinds, none over a quarter, pixel art at most a sixth", () => {
    assert.deepEqual(libraryProblems(library(even)), []);
  });

  it("catches too few images, a missing kind, a kind over a quarter and pixel art over a sixth", () => {
    assert.match(libraryProblems(library({ ...even, photo: 20 })).join("\n"), /only 285 images/);
    assert.match(
      libraryProblems(library({ ...even, icon: 0, photo: 100 })).join("\n"),
      /kind icon has no image/,
    );
    assert.match(
      libraryProblems(library({ ...even, photo: 95 })).join("\n"),
      /kind photo holds 95 of 360 images, more than 1\/4/,
    );
    assert.match(
      libraryProblems(library({ ...even, "pixel-art": 61 })).join("\n"),
      /kind pixel-art holds 61 of 336 images, more than 1\/6/,
    );
    // A sixth is the most pixel art may hold: 50 of 300 passes, 51 of 301 does not.
    const fifty = { photo: 50, screenshot: 50, diagram: 50, illustration: 50, icon: 50 };
    assert.deepEqual(libraryProblems(library({ ...fifty, "pixel-art": 50 })), []);
    assert.match(libraryProblems(library({ ...fifty, "pixel-art": 51 })).join("\n"), /pixel-art/);
  });

  it("catches a group of fewer than three images", () => {
    const m = library(even);
    m.labels[0]!.group = "lonely";
    assert.match(libraryProblems(m).join("\n"), /group lonely \(photo\) has 1 images, need 3/);
  });

  it("counts a group by kind: a name shared across kinds is two groups", () => {
    const m = library(even);
    const pixel = m.labels.filter((l) => l.kind === "pixel-art").slice(0, 2);
    const photos = m.labels.filter((l) => l.kind === "photo").slice(0, 5);
    for (const l of [...pixel, ...photos]) l.group = "animals";
    assert.match(libraryProblems(m).join("\n"), /group animals \(pixel-art\) has 2 images, need 3/);
  });
});

describe("building the manifest", () => {
  const resolved = (title: string, n: number): Resolved => ({
    commons: title,
    id: `cm-${String(n).padStart(10, "0")}`,
    file: `${title.replace(/^File:/, "").replaceAll(" ", "_")}`,
    url: `https://upload.wikimedia.org/x/${n}.jpg`,
    sha256: String(n).padStart(64, "0"),
    width: 500,
    height: 300,
    license: "CC0",
    licenseVersion: "1.0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    creator: `Maker ${n}`,
    title: `Title ${n}`,
    landingUrl: `https://commons.wikimedia.org/wiki/${title.replaceAll(" ", "_")}`,
  });
  const sources: Sources = {
    images: [
      { commons: "File:B one.jpg", kind: "photo", group: "birds" },
      { commons: "File:A two.png", kind: "icon", group: "houses" },
    ],
  };
  const items = [resolved("File:B one.jpg", 2), resolved("File:A two.png", 1)];
  const queries = [
    { kind: "photo" as const, text: "a bird" },
    { kind: "icon" as const, text: "a house" },
  ];

  it("rejects changed bytes under a retained id before copying annotations", () => {
    const before = buildManifest(items, sources, queries);
    const changed = { ...items[0]!, sha256: "a".repeat(64) };
    assert.throws(() => buildManifest([changed, items[1]!], sources, queries, before), {
      message: `${changed.id}: sha256 does not match the previous manifest for ${changed.commons}`,
    });
  });

  it("sorts by id, labels from the picks, and writes the attribution of every image", () => {
    const m = buildManifest(items, sources, queries);
    assert.deepEqual(
      m.images.map((i) => i.id),
      ["cm-0000000001", "cm-0000000002"],
    );
    assert.deepEqual(m.labels, [
      { image: "cm-0000000001", kind: "icon", group: "houses" },
      { image: "cm-0000000002", kind: "photo", group: "birds" },
    ]);
    assert.deepEqual(
      m.lookQueries,
      m.images.map((i) => i.id),
    );
    assert.deepEqual(m.strata, { kinds: [...KINDS], groups: ["birds", "houses"] });
    assert.deepEqual(
      m.writtenQueries.map((q) => [q.id, q.kind, q.text]),
      [
        ["q01", "photo", "a bird"],
        ["q02", "icon", "a house"],
      ],
    );
    const text = attribution(m);
    assert.match(text, /^# Attribution\n/);
    assert.match(text, /fetched by URL, checked by sha256 and never committed/);
    assert.match(
      text,
      /- "Title 2" by Maker 2, \[CC0 1\.0\]\(https:\/\/creativecommons\.org\/publicdomain\/zero\/1\.0\/\), https:\/\/commons\.wikimedia\.org\/wiki\/File:B_one\.jpg \(photo, B_one\.jpg\)/,
    );
    assert.deepEqual(
      resolvedFrom(m)
        .map((r) => r.commons)
        .sort(),
      ["File:A two.png", "File:B one.jpg"],
    );
    assert.deepEqual(m, buildManifest(resolvedFrom(m), sources, queries, m));
  });

  it("keeps card texts, pools and judgements of what is unchanged, and drops what changed", async () => {
    const fixture = await readManifest(fixtureUrl);
    const picks: Sources = {
      images: fixture.labels.map((l) => ({
        commons: `File:${l.image}.png`,
        kind: l.kind,
        group: l.group,
      })),
    };
    const resolvedFixture = fixture.images.map(({ card: _, ...i }) => ({
      ...i,
      commons: `File:${i.id}.png`,
    }));
    const asked = fixture.writtenQueries.map((w) => ({ kind: w.kind, text: w.text }));
    const before = buildManifest(resolvedFixture, picks, asked);
    for (const i of before.images) i.card = fixture.images.find((x) => x.id === i.id)!.card!;
    fixture.writtenQueries.forEach((w, n) => {
      Object.assign(before.writtenQueries[n]!, {
        candidates: w.candidates,
        pooledBy: w.pooledBy,
        judgements: w.judgements,
      });
    });
    before.prompts = { ...fixture.prompts, unused: "an old prompt" };
    const reworded = asked.map((q, n) => (n === 1 ? { ...q, text: "a reworded query" } : q));
    const m = buildManifest(resolvedFixture, picks, reworded, before);
    assert.equal(m.images.filter((i) => i.card).length, 24);
    assert.deepEqual(m.writtenQueries[0]!.judgements, fixture.writtenQueries[0]!.judgements);
    assert.deepEqual(m.writtenQueries[0]!.pooledBy, fixture.writtenQueries[0]!.pooledBy);
    assert.equal(m.writtenQueries[1]!.judgements, undefined);
    assert.equal(m.writtenQueries[1]!.candidates, undefined);
    // Only prompts a kept text or judgement names stay.
    assert.deepEqual(m.prompts, fixture.prompts);
    assert.deepEqual(
      buildManifest(resolvedFixture, picks, [], { ...before, images: [] }).prompts,
      {},
    );
  });

  it("refuses a pick that is unresolved, repeated or of an unknown kind", () => {
    assert.throws(() => buildManifest([items[0]!], sources, queries), /A two\.png is not resolved/);
    assert.throws(
      () => buildManifest([items[0]!, { ...items[1]!, id: items[0]!.id }], sources, queries),
      /repeats image/,
    );
    assert.throws(
      () =>
        buildManifest(items, { images: [{ ...sources.images[0]!, kind: "sticker" as Kind }] }, []),
      /sticker is not a kind/,
    );
  });
});

describe("resolving the picks", () => {
  it("downloads originals and keeps the preview dimensions for SVGs and wide files", () => {
    const thumb =
      "https://thumb.wikimedia.org/wikipedia/commons/thumb/a/ab/X.svg/500px-X.svg.png?x=1";
    assert.deepEqual(
      downloadUrl({
        mime: "image/svg+xml",
        width: 100,
        height: 80,
        thumburl: thumb,
        thumbwidth: 500,
        thumbheight: 400,
        url: "https://upload.wikimedia.org/a/ab/X.svg",
      }),
      {
        url: "https://upload.wikimedia.org/a/ab/X.svg",
        width: 500,
        height: 400,
      },
    );
    assert.deepEqual(
      downloadUrl({
        mime: "image/jpeg",
        width: 2000,
        height: 1000,
        thumburl: "https://upload.wikimedia.org/t/500px-Y.jpg",
        thumbwidth: 500,
        thumbheight: 250,
        url: "https://upload.wikimedia.org/y/Y.jpg?z",
      }),
      { url: "https://upload.wikimedia.org/y/Y.jpg", width: 500, height: 250 },
    );
    assert.deepEqual(
      downloadUrl({
        mime: "image/png",
        width: 300,
        height: 200,
        thumburl: "https://upload.wikimedia.org/t/300px-Z.png",
        url: "https://upload.wikimedia.org/z/Z.png?q",
      }),
      { url: "https://upload.wikimedia.org/z/Z.png", width: 300, height: 200 },
    );
  });

  const page = (title: string, license: string) => ({
    title,
    imageinfo: [
      {
        url: `https://upload.wikimedia.org/a/${title.replaceAll(" ", "_")}`,
        width: 400,
        height: 300,
        mime: "image/png",
        descriptionurl: `https://commons.wikimedia.org/wiki/${title.replaceAll(" ", "_")}`,
        extmetadata: {
          LicenseShortName: { value: license },
          Artist: { value: '<a href="//x">Ann &amp; Bob</a>' },
          ObjectName: { value: "A <b>picture</b>" },
        },
      },
    ],
  });

  it("asks in batches of 50 with the bench's User-Agent, checks licences and pins sha256", async () => {
    const asked: string[][] = [];
    const agents: string[] = [];
    const f = (async (url: string | URL | Request, init?: RequestInit) => {
      agents.push(new Headers(init?.headers).get("user-agent") ?? "");
      const u = new URL(String(url));
      if (u.hostname === "commons.wikimedia.org") {
        const titles = u.searchParams.get("titles")!.split("|");
        asked.push(titles);
        return Response.json({
          query: {
            normalized: [],
            pages: titles.map((t) =>
              page(t, t === "File:Bad 0.png" ? "CC BY-SA 4.0" : "CC BY 4.0"),
            ),
          },
        });
      }
      return new Response(new TextEncoder().encode(u.pathname));
    }) as typeof fetch;
    const good: Sources = {
      images: Array.from({ length: 120 }, (_, n) => ({
        commons: `File:Pic ${n + 1}.png`,
        kind: "photo" as const,
        group: "g",
      })),
    };
    good.images[1]!.id = "cm-0123456789";
    const out = await resolveImages(good, { fetch: f, sleep: async () => {} });
    assert.equal(out[1]!.id, "cm-0123456789");
    assert.deepEqual(
      asked.map((a) => a.length),
      [50, 50, 20],
    );
    assert.ok(agents.every((a) => a === USER_AGENT));
    assert.equal(out.length, 120);
    assert.equal(out[0]!.license, "CC BY");
    assert.equal(out[0]!.licenseVersion, "4.0");
    assert.equal(out[0]!.creator, "Ann & Bob");
    assert.equal(out[0]!.title, "A picture");
    assert.match(out[0]!.id, /^cm-[0-9a-f]{10}$/);
    assert.equal(out[0]!.sha256.slice(0, 10), out[0]!.id.slice(3));
    assert.equal(out[0]!.file, "Pic_1.png");
    await assert.rejects(
      resolveImages(
        { images: [{ commons: "File:Bad 0.png", kind: "photo", group: "g" }] },
        { fetch: f },
      ),
      LicenceRefused,
    );
    await assert.rejects(
      resolveImages(
        { images: [{ commons: "File:Gone.png", kind: "photo", group: "g" }] },
        {
          fetch: (async () =>
            Response.json({
              query: { pages: [{ title: "File:Gone.png", missing: true }] },
            })) as typeof fetch,
        },
      ),
      /Commons has no such file/,
    );
  });
});

describe("real manifest", () => {
  const sources = (): Sources => JSON.parse(readFileSync(sourcesUrl, "utf8")) as Sources;

  it("holds at least 300 openly licensed images of six kinds and at least 60 written queries", async () => {
    const m = await readManifest(realUrl);
    assert.deepEqual(checkManifest(m, { cardsPending: true }), []);
    assert.deepEqual(libraryProblems(m), []);
    assert.ok(m.images.length >= 300);
    assert.ok(m.writtenQueries.length >= 60);
    for (const q of m.writtenQueries) assert.ok((KINDS as readonly string[]).includes(q.kind));
    // No written query keeps a rule-made label: relevance comes only from judgements.
    for (const q of m.writtenQueries) assert.equal(q.relevant, undefined);
  });

  it("is what build-manifest.ts makes from sources.json, queries.ts and its own resolved images", async () => {
    const m = await readManifest(realUrl);
    const picks = sources();
    const byTitle = new Map(picks.images.map((p) => [p.commons.replaceAll("_", " "), p.id]));
    for (const image of resolvedFrom(m)) {
      assert.equal(image.id, byTitle.get(image.commons));
      assert.ok(!image.url.includes("/thumb/"), image.id);
    }
    assert.deepEqual(m, buildManifest(resolvedFrom(m), picks, WRITTEN_QUERIES, m));
    assert.deepEqual(
      m.writtenQueries.map((q) => ({ kind: q.kind, text: q.text })),
      WRITTEN_QUERIES,
    );
  });

  it("credits every image in ATTRIBUTION.md, which is what the builder writes", async () => {
    const m = await readManifest(realUrl);
    const text = readFileSync(attributionUrl, "utf8");
    assert.equal(text, attribution(m));
    for (const i of m.images) assert.ok(text.includes(i.landingUrl), i.id);
  });

  it("has written queries that are unique and hold no picked file's name", () => {
    assert.equal(new Set(WRITTEN_QUERIES.map((q) => q.text)).size, WRITTEN_QUERIES.length);
    const phrase = (s: string) =>
      s
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
    const stems = sources().images.map((p) =>
      p.commons.replace(/^File:/, "").replace(/(\.svg)?\.[^./]+$/i, ""),
    );
    const holdsStem = (text: string, stem: string) => {
      // A one-word lower-case stem names a subject, which a truthful query may say.
      if (/^\p{L}+$/u.test(stem) && stem === stem.toLowerCase()) return false;
      return phrase(stem) !== "" && ` ${phrase(text)} `.includes(` ${phrase(stem)} `);
    };
    for (const q of WRITTEN_QUERIES)
      for (const stem of stems)
        assert.equal(holdsStem(q.text, stem), false, `"${q.text}" holds ${stem}`);
  });
});
