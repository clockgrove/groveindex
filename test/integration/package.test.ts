import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";

const repo = join(import.meta.dirname, "../..");

const { dependencies } = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
const shared: Record<string, string> = Object.fromEntries(
  ["@clockgrove/grovestore", "@clockgrove/groveconvert"].map((name) => [name, dependencies[name]]),
);

function pnpm(args: string[], cwd: string): void {
  const execPath = process.env.npm_execpath;
  assert.ok(execPath, "npm_execpath is not set: run this test with `pnpm test`");
  const script = /\.[cm]?js$/.test(execPath);
  execFileSync(script ? process.execPath : execPath, script ? [execPath, ...args] : args, {
    cwd,
    stdio: "pipe",
  });
}

function npmInstall(tarball: string, cwd: string, cache: string): void {
  const nodeDir = dirname(process.execPath);
  const npmCli = [
    join(nodeDir, "node_modules/npm/bin/npm-cli.js"),
    join(nodeDir, "../lib/node_modules/npm/bin/npm-cli.js"),
  ].find((candidate) => existsSync(candidate));
  assert.ok(npmCli, `npm-cli.js not found next to ${process.execPath}`);
  // Registry metadata can advertise a release before its tarball reaches the CDN.
  // Use a whole hour so the cutoff avoids the AWS SDK batch published late in the hour.
  const before = new Date(Date.now() - 5 * 60_000);
  before.setUTCMinutes(0, 0, 0);
  execFileSync(
    process.execPath,
    [
      npmCli,
      "install",
      tarball,
      // By address, as the cutoff would refuse a version of ours that is minutes old.
      ...Object.entries(shared).map(
        ([name, range]) =>
          `${name}@https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${range.slice(1)}.tgz`,
      ),
      `--before=${before.toISOString()}`,
      "--omit=dev",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--cache",
      cache,
    ],
    { cwd, stdio: "pipe" },
  );
}

function node(args: string[], cwd: string): string {
  return execFileSync(process.execPath, args, { cwd, encoding: "utf8", stdio: "pipe" });
}

async function listFiles(dir: string, prefix = ""): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...(await listFiles(join(dir, entry.name), rel)));
    else found.push(rel);
  }
  return found;
}

async function checkRuntime(cwd: string): Promise<void> {
  // Count real directories, including pnpm's virtual store, without following links.
  const entries = await readdir(join(cwd, "node_modules"), {
    recursive: true,
    withFileTypes: true,
  });
  for (const [name, expected] of Object.entries({
    "@huggingface/transformers": 1,
    "onnxruntime-node": 1,
    openai: 0,
  })) {
    const suffix = sep + join("node_modules", name);
    const copies = entries.filter(
      (entry) => entry.isDirectory() && join(entry.parentPath, entry.name).endsWith(suffix),
    );
    assert.equal(copies.length, expected, name);
  }
  const result = node(
    [
      "--input-type=module",
      "--eval",
      `
    import { ScriptedEmbedder, openIndex } from "@clockgrove/groveindex";
    const index = await openIndex({
      backend: "local", dir: ".index", embedder: new ScriptedEmbedder(), fields: {},
    });
    try {
      await index.put({ id: "notes/1", markdown: "A red lantern." });
      const { hits } = await index.find({ words: "red lantern" });
      console.log(hits[0]?.id);
    } finally {
      await index.close();
    }
  `,
    ],
    cwd,
  );
  assert.equal(result.trim(), "notes/1");
}

describe("published tarball", { timeout: 600_000 }, () => {
  let scratch = "";
  let project = "";
  let tarball: string;
  let installed = "";

  before(async () => {
    scratch = await mkdtemp(join(tmpdir(), "groveindex-package-"));
    tarball = process.env.GROVEINDEX_TARBALL ?? "";
    if (!tarball) {
      const packDir = join(scratch, "pack");
      await mkdir(packDir);
      pnpm(["pack", "--pack-destination", packDir], repo);
      const packed = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
      assert.equal(packed.length, 1, `expected one tarball, got ${packed.join(", ")}`);
      tarball = join(packDir, packed[0] as string);
    }
    project = join(scratch, "project");
    await mkdir(project);
    await writeFile(
      join(project, "package.json"),
      JSON.stringify({ name: "tarball-check", private: true, type: "module" }),
    );
    npmInstall(resolve(tarball), project, join(scratch, "npm-cache"));
    installed = join(project, "node_modules", "@clockgrove", "groveindex");
  });

  after(async () => {
    if (scratch) await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
  });

  it("installs one model runtime and searches local documents with npm", async () => {
    await checkRuntime(project);
  });

  it("installs one model runtime and searches local documents with pnpm", async () => {
    const cwd = join(scratch, "pnpm");
    await mkdir(cwd);
    await writeFile(join(cwd, "package.json"), JSON.stringify({ private: true, type: "module" }));
    pnpm(["add", "--ignore-scripts", resolve(tarball)], cwd);
    await checkRuntime(cwd);
  });

  it("bundles only LanceDB's own code and licence and declares its runtime dependencies", async () => {
    const name = "@lancedb/lancedb";
    const manifest = async (dir: string) =>
      JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
    const root = await manifest(installed);
    const bundle = join(installed, "node_modules", name);
    const lance = await manifest(bundle);
    const upstream = await manifest(join(repo, "node_modules", name));
    assert.deepEqual(root.bundleDependencies, [name]);
    assert.equal(lance.version, upstream.version);
    assert.equal(root.dependencies[name], upstream.version);
    assert.equal(lance.dependencies, undefined);
    assert.equal(lance.optionalDependencies, undefined);
    assert.match(await readFile(join(bundle, "LICENSE"), "utf8"), /Apache License\s+Version 2.0/);
    for (const [dep, range] of Object.entries(upstream.dependencies)) {
      assert.equal(root.dependencies[dep], range);
    }
    for (const [dep, version] of Object.entries(upstream.optionalDependencies)) {
      if (dep !== "openai" && dep !== "@huggingface/transformers") {
        assert.equal(root.optionalDependencies[dep], version);
      }
    }
  });

  it("ships only built JavaScript, the LanceDB bundle and the agent skill", async () => {
    const files = await listFiles(installed);
    for (const file of files) {
      assert.ok(
        ["package.json", "LICENSE", "README.md", "skills/groveindex/SKILL.md"].includes(file) ||
          file.startsWith("dist/") ||
          /^node_modules\/@lancedb\/lancedb\/(LICENSE$|package\.json$|dist\/)/.test(file),
        `unexpected file ${file}`,
      );
      if (file.startsWith("dist/") && file.endsWith(".ts")) {
        assert.ok(file.endsWith(".d.ts"), `TypeScript source in dist: ${file}`);
      }
    }
    for (const required of [
      "node_modules/@lancedb/lancedb/dist/index.js",
      "dist/index.js",
      "dist/index.d.ts",
      "dist/cli.js",
      "dist/gidx.js",
      "dist/cloudflare/server.js",
      "skills/groveindex/SKILL.md",
    ]) {
      assert.ok(files.includes(required), `${required} missing`);
    }
  });

  it("has a public release manifest pointing at dist", async () => {
    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    assert.equal("private" in manifest, false);
    assert.match(manifest.version, /^\d+\.\d+\.\d+(-rc\.\d+)?$/);
    assert.deepEqual(manifest.exports["."], {
      types: "./dist/index.d.ts",
      default: "./dist/index.js",
    });
    assert.equal(manifest.bin.gidx, "./dist/gidx.js");
    assert.deepEqual(manifest.files, ["dist", "skills", "LICENSE", "README.md"]);
  });

  it("publishes optional peer ranges starting at the tested versions", async () => {
    const source = JSON.parse(await readFile(join(repo, "package.json"), "utf8"));
    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    const ranges = Object.fromEntries(
      Object.keys(source.peerDependenciesMeta).map((name) => [
        name,
        `^${source.devDependencies[name]}`,
      ]),
    );
    assert.deepEqual(manifest.peerDependencies, ranges);
    assert.deepEqual(manifest.peerDependenciesMeta, source.peerDependenciesMeta);
  });

  it("shares one installed copy each of GroveStore and GroveConvert with the project", async () => {
    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    const lock = JSON.parse(await readFile(join(project, "package-lock.json"), "utf8"));
    for (const [name, range] of Object.entries(shared)) {
      assert.equal(manifest.dependencies[name], range);
      const path = `node_modules/${name}`;
      const copies = Object.keys(lock.packages).filter(
        (key) => key === path || key.endsWith(`/${path}`),
      );
      assert.deepEqual(copies, [path]);
      assert.ok(existsSync(join(project, path, "package.json")));
    }
  });

  it("links the gidx binary", () => {
    const bin = process.platform === "win32" ? "gidx.cmd" : "gidx";
    assert.ok(existsSync(join(project, "node_modules", ".bin", bin)));
  });

  it("runs the CLI", async () => {
    const cli = join(installed, "dist", "gidx.js");
    assert.ok(node([cli, "--help"], project).startsWith("Usage: gidx"));
    const manifest = JSON.parse(await readFile(join(installed, "package.json"), "utf8"));
    assert.equal(node([cli, "--version"], project).trim(), manifest.version);
  });

  it("imports the library by name", async () => {
    await writeFile(
      join(project, "check.mjs"),
      [
        'import * as m from "@clockgrove/groveindex";',
        "console.log(JSON.stringify(Object.keys(m).sort()));",
        "",
      ].join("\n"),
    );
    const names = JSON.parse(node(["check.mjs"], project)) as string[];
    const client = 'import { GroveIndexClient } from "@clockgrove/groveindex/client";';
    const made = `${client} new GroveIndexClient({ url: "http://x", key: "k" });`;
    node(["--input-type=module", "--eval", made], project);
    for (const name of ["openIndex", "syncSource", "startServer"]) {
      assert.ok(names.includes(name), `${name} not exported`);
    }
    await writeFile(
      join(project, "resolve.mjs"),
      'console.log(import.meta.resolve("@clockgrove/groveindex"));\n',
    );
    // Real paths on both sides: macOS's temporary directory sits behind a symlink.
    assert.equal(
      realpathSync(fileURLToPath(node(["resolve.mjs"], project).trim())),
      realpathSync(join(installed, "dist", "index.js")),
    );
  });
});
