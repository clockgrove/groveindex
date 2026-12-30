import assert from "node:assert/strict";
import { it } from "node:test";
import { type Declaration, page, readExports } from "../../scripts/reference.ts";
import * as root from "../../src/index.ts";

const { exports, declared } = readExports();
const names = new Set(exports.map((d) => d.name));

/** The names a declaration mentions, outside its comments and strings. */
const mentioned = ({ name, text }: Declaration) =>
  (
    text
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/"[^"]*"/g, "")
      .match(/\b[A-Z]\w+\b/g) ?? []
  ).filter((other) => other !== name);

it("the reference page can be written, with a section for every export", () => {
  const written = page(exports);
  for (const { name } of exports) assert.ok(written.includes(`\n### ${name}\n`), name);
  const values = exports.filter((d) => !d.isType).map((d) => d.name);
  assert.deepEqual(values.sort(), Object.keys(root).sort());
});

it("every type an export mentions is exported, and every exported type is mentioned", () => {
  const used = new Set(exports.flatMap(mentioned));
  assert.deepEqual(
    [...used].filter((name) => declared.has(name) && !names.has(name)),
    [],
  );
  const types = exports.filter((d) => d.isType).map((d) => d.name);
  assert.deepEqual(
    types.filter((name) => !used.has(name)),
    [],
  );
});
