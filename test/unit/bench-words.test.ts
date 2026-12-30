import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { BACKGROUND_NOTE } from "../../bench/card-text.ts";
import { buildFixtureManifest } from "../../bench/fixture.ts";
import { CARD_PROMPT, readManifest } from "../../bench/manifest.ts";
import { JUDGE_PROMPT, judgePromptRecord } from "../../bench/relevance.ts";
import { WRITTEN_QUERIES } from "../../bench/queries.ts";

/**
 * The words of one narrow domain, built from pieces so this file does not hold them: the bench
 * describes a person searching their own media library.
 */
const G = ["ga", "me"].join("");
const S = ["spri", "te"].join("");
const DOMAIN_WORDS = new RegExp(
  `\\b(${G}s?|${G.slice(0, 3)}ming|${S}s?)\\b|${G}[- ]?(assets?|developers?|devs?)|\\bdevelopers?\\b`,
  "i",
);

const fixtureUrl = new URL("../../bench/fixture/manifest.json", import.meta.url);
const realUrl = new URL("../../bench/manifest.json", import.meta.url);

describe("the bench speaks of a person's own media library", () => {
  it("holds the words it checks for", () => {
    for (const text of [
      `a ${G} asset`,
      `pixel ${S}s`,
      `a ${G.toUpperCase()} developer`,
      `dev tools for ${G}s`,
      "developers",
    ])
      assert.match(text, DOMAIN_WORDS, text);
    for (const text of ["pixel art house", "a small brown bird", "a media library"])
      assert.doesNotMatch(text, DOMAIN_WORDS, text);
  });

  it("keeps the narrow domain words out of every written query", async () => {
    const queries = [
      ...WRITTEN_QUERIES.map((q) => q.text),
      ...buildFixtureManifest().writtenQueries.map((q) => q.text),
      ...(await readManifest(fixtureUrl)).writtenQueries.map((q) => q.text),
      ...(await readManifest(realUrl)).writtenQueries.map((q) => q.text),
    ];
    assert.ok(queries.length >= 60);
    for (const text of queries) assert.doesNotMatch(text, DOMAIN_WORDS, text);
  });

  it("keeps them out of the card prompt, the added sentence and the judge prompt", () => {
    for (const text of [CARD_PROMPT, BACKGROUND_NOTE, JUDGE_PROMPT, judgePromptRecord()])
      assert.doesNotMatch(text, DOMAIN_WORDS, text);
    assert.match(CARD_PROMPT, /personal media library/);
    assert.match(JUDGE_PROMPT, /their own media library/);
    assert.match(judgePromptRecord(), /media library/);
  });

  it("keeps them out of every prompt the committed manifests store", async () => {
    for (const url of [fixtureUrl, realUrl]) {
      const m = await readManifest(url);
      for (const [key, text] of Object.entries(m.prompts))
        assert.doesNotMatch(text, DOMAIN_WORDS, `${url.pathname} prompt ${key}`);
    }
    const fixture = await readManifest(fixtureUrl);
    assert.ok(Object.values(fixture.prompts).includes(CARD_PROMPT));
    assert.ok(Object.values(fixture.prompts).includes(judgePromptRecord()));
  });

  it("keeps them out of the prompts and fallbacks in the paid steps' sources", () => {
    for (const file of [
      "write-card-texts.ts",
      "judge-relevance.ts",
      "card-text.ts",
      "relevance.ts",
    ]) {
      const text = readFileSync(new URL(`../../bench/${file}`, import.meta.url), "utf8");
      assert.doesNotMatch(text, DOMAIN_WORDS, file);
    }
  });
});
