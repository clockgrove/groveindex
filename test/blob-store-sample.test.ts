import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { sha256Hex } from "../src/source.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const run = promisify(execFile);
const sample = resolve(import.meta.dirname, "../examples/blob-store");
const repoRoot = resolve(import.meta.dirname, "..");

/** Unpacks a gzipped tarball's regular files into `target`, dropping the leading `package/`. */
async function unpack(tgz: Buffer, target: string): Promise<void> {
  const tar = gunzipSync(tgz);
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, to: number) =>
      header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const prefix = field(345, 500);
    const name = (prefix ? `${prefix}/` : "") + field(0, 100);
    const size = Number.parseInt(field(124, 136).trim() || "0", 8);
    const type = field(156, 157);
    const body = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
    if (type !== "0" && type !== "") continue;
    const path = join(target, name.replace(/^package\//, ""));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
}

/** Installs the package as `pnpm pack` publishes it: a real copy under `node_modules`, not a link
 * to the checkout. Its dependencies are linked from the checkout's install, as an install puts them
 * beside it. */
async function installPacked(dir: string): Promise<void> {
  const packs = join(dir, "packs");
  await mkdir(packs);
  // pnpm sets npm_execpath to itself (a script or a binary) when it runs the tests; otherwise use
  // pnpm from PATH.
  const self = process.env.npm_execpath;
  const pnpm = self && basename(self).startsWith("pnpm") ? self : "pnpm";
  const [cmd, pre] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  await run(cmd, [...pre, "pack", "--pack-destination", packs], {
    cwd: repoRoot,
    timeout: 120_000,
  });
  const tarball = (await readdir(packs)).find((name) => name.endsWith(".tgz"));
  assert.ok(tarball, "pnpm pack wrote no tarball");
  const target = join(dir, "node_modules", "groveindex");
  await unpack(await readFile(join(packs, tarball)), target);
  const manifest = JSON.parse(await readFile(join(target, "package.json"), "utf8")) as {
    dependencies: Record<string, string>;
  };
  for (const name of Object.keys(manifest.dependencies)) {
    const link = join(dir, "node_modules", name);
    await mkdir(dirname(link), { recursive: true });
    await symlink(join(repoRoot, "node_modules", name), link, "junction");
  }
}

test("the sample app stores and reads media by hash through the packed package", async () => {
  const dir = await tempDir("blob-sample");
  try {
    await copyFile(join(sample, "package.json"), join(dir, "package.json"));
    await copyFile(join(sample, "app.ts"), join(dir, "app.ts"));
    await installPacked(dir);

    const input = Buffer.from("media bytes for the sample\n");
    const inputPath = join(dir, "input.bin");
    await writeFile(inputPath, input);
    const hash = sha256Hex(input);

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
