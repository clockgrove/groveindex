import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseBars, readBars } from "../bench/bars.ts";

// The image bars of docs/bench.md; the media slots are filled by the maintainer and tested in bench-media.test.ts.
const DESIGN: Record<string, [string, number]> = {
  "look-category": [">=", 0.85],
  "look-recall10": [">=", 0.65],
  "look-pixel16": [">=", 0.5],
  "words-image-p5": [">=", 0.45],
  "words-shipped-p5": [">=", 0.65],
  "filters-rebuild": ["=", 1],
  "text-query-p95": ["<=", 150],
  "image-query-p95": ["<=", 500],
  "search-10k": ["<", 1000],
  indexing: ["<=", 150],
  "freshness-2000": ["<=", 100],
};

describe("bars in docs/bench.md", () => {
  it("list every bar with its value", async () => {
    const bars = await readBars();
    const image = [...bars].filter(([id]) => !id.startsWith("media-"));
    assert.deepEqual(Object.fromEntries(image.map(([id, b]) => [id, [b.op, b.value]])), DESIGN);
  });

  it("states the precision, and the one re-run rule", async () => {
    const text = await (await import("node:fs/promises")).readFile(
      new URL("../docs/bench.md", import.meta.url),
      "utf8",
    );
    assert.match(text, /±0\.05/);
    assert.match(text, /re-run once/);
  });

  it("words look-pixel16 as recall@10 and names the library each measure runs on", async () => {
    const text = await (await import("node:fs/promises")).readFile(
      new URL("../docs/bench.md", import.meta.url),
      "utf8",
    );
    assert.match(text, /\| look-pixel16 +\| By look: recall@10 on 16-px pixel art +\|/);
    assert.match(text, /inventory-full\.csv/);
    assert.match(text, /LanceStore/);
  });

  it("parses a table row", () => {
    const [b] = parseBars("| x-y | Measure | <= 150 ms | reference box |");
    assert.deepEqual(b, { id: "x-y", op: "<=", value: 150, unit: "ms", where: "reference box" });
  });
});
