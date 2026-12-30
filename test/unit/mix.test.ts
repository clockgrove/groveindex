import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type MixList, mixByScores } from "../../src/mix.ts";

const list = (
  kind: MixList["kind"],
  scores: [string, number][],
  match?: MixList["match"],
): MixList => ({
  kind,
  match,
  passages: scores.map(([document, score]) => ({ key: `${document}#0`, document, score })),
});
const documents = (lists: MixList[], tops: number[]) =>
  mixByScores(lists, tops).map((m) => m.document);
const SIGLIP = { logitScale: 4.724453449249268, logitBias: -16.771724700927734, odds: 10 };

describe("the mix of a words query's rankings", () => {
  const vectors = list("text", [
    ["meaning", 0.6],
    ["both", 0.5],
    ["words", 0.2],
    ["far", 0.1],
  ]);

  it("follows the keywords when one passage holds every word at its best", () => {
    const keywords = list("keywords", [
      ["words", 9],
      ["both", 4],
    ]);
    assert.deepEqual(documents([keywords, vectors], [5, 4]).slice(0, 2), ["words", "both"]);
  });

  it("follows the vectors when the best keyword passage holds little of the question", () => {
    const keywords = list("keywords", [
      ["words", 1],
      ["both", 0.5],
    ]);
    assert.deepEqual(documents([keywords, vectors], [5, 4]).slice(0, 2), ["meaning", "both"]);
  });

  it("counts a word no passage holds as much as the rarest word found", () => {
    const keywords = list("keywords", [["words", 5]]);
    // Without the missing word the keywords would decide alone.
    assert.equal(documents([keywords, vectors], [5, 0])[0], "meaning");
  });

  it("gives the same first results however deep the rankings were read", () => {
    const deep = (kind: MixList["kind"], n: number, of: (i: number) => number) =>
      list(
        kind,
        Array.from({ length: n }, (_, i) => [`${kind === "text" ? "v" : "k"}${i % 300}`, of(i)]),
      );
    const read = (n: number) =>
      documents(
        [deep("keywords", n, (i) => 9 - i / 50), deep("text", n, (i) => 0.8 - i / 1000)],
        [6, 6],
      );
    assert.deepEqual(read(400).slice(0, 100), read(100).slice(0, 100));
  });

  it("keeps the document a ranking puts first among the first ten", () => {
    const keywords = list("keywords", [["rare", 1]]);
    const many = list(
      "text",
      Array.from({ length: 50 }, (_, i) => [`d${i}`, 0.9 - i / 100]),
    );
    const first = documents([keywords, many], [5, 5]).slice(0, 10);
    assert.ok(first.includes("rare"));
    assert.equal(first[0], "d0");
    // A ranking without a share seats its first document and no other.
    const clips = list(
      "sound",
      Array.from({ length: 50 }, (_, i) => [`clip${i}`, 0.9 - i / 100]),
    );
    const beside = documents([many, clips], []).slice(0, 10);
    assert.deepEqual(
      beside.filter((d) => d.startsWith("clip")),
      ["clip0"],
    );
  });

  it("puts a picture first only when the picture model says the words match it", () => {
    const text = list("text", [
      ["report", 0.3],
      ["notes", 0.2],
    ]);
    const mixed = (cosine: number) =>
      documents(
        [
          text,
          list(
            "pictures",
            [
              ["photo", cosine],
              ["sketch", 0.02],
            ],
            SIGLIP,
          ),
        ],
        [],
      )[0];
    assert.equal(mixed(0.17), "photo");
    assert.equal(mixed(0.08), "report");
  });
});
