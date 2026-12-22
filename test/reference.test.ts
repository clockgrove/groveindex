import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { type Declaration, PAGE, page, readExports } from "../scripts/reference.ts";
import * as root from "../src/index.ts";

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

it("docs/reference.md has every export as it is declared; run `pnpm reference` to update it", async () => {
  assert.equal(await readFile(PAGE, "utf8"), page(exports));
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
