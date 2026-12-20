import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const run = promisify(execFile);
const sample = resolve(import.meta.dirname, "../examples/blob-store");
const repoRoot = resolve(import.meta.dirname, "..");

test("the sample app stores and reads media by hash through the package by name", async () => {
  const dir = await tempDir("blob-sample");
  try {
    await copyFile(join(sample, "package.json"), join(dir, "package.json"));
    await copyFile(join(sample, "app.ts"), join(dir, "app.ts"));
    await mkdir(join(dir, "node_modules"));
    await symlink(repoRoot, join(dir, "node_modules", "groveindex"), "junction");

    const input = Buffer.from("media bytes for the sample\n");
    const inputPath = join(dir, "input.bin");
    await writeFile(inputPath, input);
    const hash = createHash("sha256").update(input).digest("hex");

    const { stdout } = await run(process.execPath, ["app.ts", join(dir, "store"), inputPath], {
      cwd: dir,
      timeout: 60_000,
    });
    const lines = stdout.trim().split("\n");
    assert.equal(lines[0], `stored ${hash}`);
    assert.ok(lines.includes("has true"));
    assert.ok(lines.includes(`read ${input.length} bytes, same`));
    assert.ok(lines.includes("auth local"));
    assert.ok(lines.includes("put allowed probe"));
    assert.ok(lines.some((l) => l.startsWith("refused unknown_scheme: ")));

    assert.deepEqual(await readFile(join(dir, "store", "sha256", hash)), input);
  } finally {
    await cleanup(dir);
  }
});

test("the sample app imports only the package and node builtins", async () => {
  const source = await readFile(join(sample, "app.ts"), "utf8");
  const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    (m) => m[1] as string,
  );
  assert.ok(specifiers.includes("groveindex"));
  for (const s of specifiers) assert.ok(s === "groveindex" || s.startsWith("node:"), s);
});
