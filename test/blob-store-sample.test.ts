import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const run = promisify(execFile);
const sample = resolve(import.meta.dirname, "../examples/blob-store");
const storePackage = resolve(import.meta.dirname, "../packages/groveindex-store");
const storeName = "@clockgrove/groveindex-store";
const heavy = [
  "@lancedb/lancedb",
  "@huggingface/transformers",
  "onnxruntime-node",
  "onnxruntime-web",
  "apache-arrow",
  "sharp",
];

let packDir: string;
let cacheDir: string;
let tarball: string;

/** Packs the store package with pnpm, as it is published. */
async function pack(destination: string): Promise<string> {
  // pnpm sets npm_execpath to itself (a script or a binary) when it runs the tests; otherwise use
  // pnpm from PATH.
  const self = process.env.npm_execpath;
  const pnpm = self && basename(self).startsWith("pnpm") ? self : "pnpm";
  const [cmd, pre] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
  await run(cmd, [...pre, "pack", "--pack-destination", destination], {
    cwd: storePackage,
    timeout: 120_000,
  });
  const name = (await readdir(destination)).find((n) => n.endsWith(".tgz"));
  assert.ok(name, "pnpm pack wrote no tarball");
  return join(destination, name);
}

/** The npm CLI script that ships next to node, under the Windows or the Unix layout. */
function npmCli(): string {
  const bin = dirname(process.execPath);
  const found = [
    join(bin, "node_modules/npm/bin/npm-cli.js"),
    join(bin, "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((path) => existsSync(path));
  assert.ok(found, "npm-cli.js not found next to node");
  return found;
}

/** Installs the packed tarball into `dir` from npm's own offline cache directory. */
async function installTarball(dir: string): Promise<void> {
  await run(
    process.execPath,
    [npmCli(), "install", "--offline", "--no-audit", "--no-fund", tarball],
    { cwd: dir, timeout: 120_000, env: { ...process.env, npm_config_cache: cacheDir } },
  );
}

before(async () => {
  packDir = await tempDir("blob-pack");
  cacheDir = await tempDir("blob-npm-cache");
  tarball = await pack(packDir);
});

after(async () => {
  await cleanup(packDir);
  await cleanup(cacheDir);
});

test("the sample app stores and reads media by hash from the packed package", async () => {
  const dir = await tempDir("blob-sample");
  try {
    await copyFile(join(sample, "package.json"), join(dir, "package.json"));
    await copyFile(join(sample, "app.ts"), join(dir, "app.ts"));
    await installTarball(dir);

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

    const manifest = JSON.parse(await readFile(join(sample, "package.json"), "utf8")) as {
      dependencies: Record<string, string>;
    };
    assert.deepEqual(Object.keys(manifest.dependencies), [storeName]);
  } finally {
    await cleanup(dir);
  }
});

test("the sample app imports only the package and node builtins", async () => {
  const source = await readFile(join(sample, "app.ts"), "utf8");
  const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map(
    (m) => m[1] as string,
  );
  assert.ok(specifiers.includes("@clockgrove/groveindex-store"));
  for (const s of specifiers)
    assert.ok(s === "@clockgrove/groveindex-store" || s.startsWith("node:"), s);
});

/** Every package directory name under `root`, descending into scopes and nested node_modules. */
async function installedNames(root: string): Promise<string[]> {
  const names: string[] = [];
  const walk = async (dir: string, scope: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(dir, entry.name);
      if (entry.name.startsWith("@")) {
        await walk(path, `${entry.name}/`);
        continue;
      }
      names.push(scope + entry.name);
      const nested = join(path, "node_modules");
      if (existsSync(nested)) await walk(nested, "");
    }
  };
  await walk(root, "");
  return names;
}

test("the packed store package installs into an empty project with no heavy dependency", async () => {
  const dir = await tempDir("blob-empty");
  try {
    await writeFile(join(dir, "package.json"), '{"name":"empty","private":true}');
    await installTarball(dir);

    const modules = join(dir, "node_modules");
    assert.deepEqual((await readdir(modules)).sort(), [".package-lock.json", "@clockgrove"]);
    const names = await installedNames(modules);
    assert.deepEqual(names, [storeName]);
    for (const name of heavy) assert.ok(!names.includes(name), name);

    const manifest = JSON.parse(
      await readFile(join(modules, storeName, "package.json"), "utf8"),
    ) as Record<string, unknown>;
    for (const key of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      assert.equal(manifest[key], undefined, key);
    }
  } finally {
    await cleanup(dir);
  }
});
