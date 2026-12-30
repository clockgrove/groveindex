import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { OLDEST_NODE, tooOld } from "../../src/node-version.ts";

it("gidx tells an older Node than package.json asks for, and no other", async () => {
  const manifest = JSON.parse(
    await readFile(join(import.meta.dirname, "../../package.json"), "utf8"),
  );
  assert.equal(manifest.engines.node, `>=${OLDEST_NODE}`);
  assert.equal(tooOld("24.20.0"), "gidx needs Node 26 or later. This is Node 24.20.0.");
  assert.equal(tooOld(`${OLDEST_NODE}.0.0`), undefined);
});
