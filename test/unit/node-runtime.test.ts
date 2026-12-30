import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

/** Writes a package that depends on `needs` and exports their names in brackets after its own. */
function pack(root: string, at: string, name: string, needs: string[] = []) {
  const dir = join(root, at, "node_modules", name);
  mkdirSync(dir, { recursive: true });
  const dependencies = Object.fromEntries(needs.map((need) => [need, "*"]));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name, main: "main.js", dependencies }));
  const loads = needs.map((need) => `require("${need}")`).join(", ");
  writeFileSync(
    join(dir, "main.js"),
    `module.exports = "${at}/${name}[" + [${loads}].join() + "]";`,
  );
}

test("the sandbox resolves packages as npm lays them out, nested and hoisted", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "gidx-runtime-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, "app");
  mkdirSync(app);
  writeFileSync(join(app, "package.json"), "{}");
  cpSync(join(import.meta.dirname, "../../src"), join(app, "src"), { recursive: true });
  pack(app, "", "reader", ["codec"]);
  pack(app, "", "codec", ["safe"]);
  pack(app, "", "safe");
  // reader needs another codec, whose own dependency stays hoisted, and one that is nested deeper.
  pack(app, "node_modules/reader", "codec", ["safe", "table"]);
  pack(app, "node_modules/reader/node_modules/codec", "table", ["safe", "codec"]);

  const { nodeRuntime } = await import(pathToFileURL(join(app, "src/sandbox.ts")).href);
  const { files, links } = nodeRuntime([], ["reader", "codec"]) as Record<
    string,
    [string, string][]
  >;
  // Lay the mounts out in a folder of their own, as the sandbox does at its root.
  const box = join(root, "box");
  for (const [from, to] of files!) cpSync(from, join(box, to), { recursive: true });
  for (const [to, at] of links!) {
    mkdirSync(dirname(join(box, at)), { recursive: true });
    symlinkSync(join(box, to), join(box, at));
  }
  const load = (from: string) => createRequire(join(from, "package.json"));
  for (const name of ["reader", "codec"])
    assert.equal(load(join(box, "app"))(name), load(app)(name));
});
