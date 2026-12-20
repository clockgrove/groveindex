import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { gunzipSync } from "node:zlib";
import { release } from "../scripts/release.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

const STORE = "@clockgrove/groveindex-store";
const repoRoot = resolve(import.meta.dirname, "..");

async function fakeRoot(
  root: Record<string, unknown> = {},
  store: Record<string, unknown> = {},
): Promise<string> {
  const dir = await tempDir("release");
  const storeDir = join(dir, "packages", "groveindex-store");
  await mkdir(storeDir, { recursive: true });
  await writeFile(
    join(dir, "package.json"),
    JSON.stringify({
      name: "groveindex",
      version: "0.1.0",
      dependencies: { [STORE]: "workspace:*" },
      ...root,
    }),
  );
  await writeFile(
    join(storeDir, "package.json"),
    JSON.stringify({ name: STORE, version: "0.1.0", ...store }),
  );
  return dir;
}

function recorder() {
  const calls: [string, string[], string][] = [];
  return { calls, run: async (c: string, a: string[], d: string) => void calls.push([c, a, d]) };
}

test("publishes the store, then the root, at the same version", async () => {
  const dir = await fakeRoot();
  try {
    for (const dryRun of [false, true]) {
      const { calls, run } = recorder();
      await release({ root: dir, dryRun, run });
      const args = ["publish", "--access", "public", ...(dryRun ? ["--dry-run"] : [])];
      assert.deepEqual(calls, [
        ["pnpm", args, join(dir, "packages", "groveindex-store")],
        ["pnpm", args, dir],
      ]);
    }
  } finally {
    await cleanup(dir);
  }
});

test("stops at the first failure", async () => {
  const dir = await fakeRoot();
  try {
    const calls: string[] = [];
    await assert.rejects(
      release({
        root: dir,
        dryRun: false,
        run: async (_c, _a, cwd) => {
          calls.push(cwd);
          throw new Error("publish failed");
        },
      }),
      /publish failed/,
    );
    assert.equal(calls.length, 1);
  } finally {
    await cleanup(dir);
  }
});

const refusals: [string, Record<string, unknown>, Record<string, unknown>, RegExp][] = [
  ["differing versions", {}, { version: "0.2.0" }, /versions differ/],
  ["a non-workspace dependency", { dependencies: { [STORE]: "0.1.0" } }, {}, /workspace:\*/],
  ["a private root", { private: true }, {}, /private/],
  ["a private store", {}, { private: true }, /private/],
];
for (const [name, root, store, message] of refusals) {
  test(`refuses ${name} before running anything`, async () => {
    const dir = await fakeRoot(root, store);
    try {
      const { calls, run } = recorder();
      await assert.rejects(release({ root: dir, dryRun: false, run }), message);
      assert.deepEqual(calls, []);
    } finally {
      await cleanup(dir);
    }
  });
}

function tarEntry(tgz: Buffer, wanted: string): Buffer {
  const tar = gunzipSync(tgz);
  for (let at = 0; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, to: number) =>
      header.subarray(from, to).toString("utf8").replace(/\0.*$/s, "");
    const size = Number.parseInt(field(124, 136).trim() || "0", 8);
    if (field(0, 100) === wanted) return tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${wanted} not in tarball`);
}

test("the packed root depends on the store at the store's version", async () => {
  const dir = await tempDir("release-pack");
  try {
    const self = process.env.npm_execpath;
    const pnpm = self && basename(self).startsWith("pnpm") ? self : "pnpm";
    const [cmd, pre] = /\.[cm]?js$/.test(pnpm) ? [process.execPath, [pnpm]] : [pnpm, []];
    await promisify(execFile)(cmd, [...pre, "pack", "--pack-destination", dir], {
      cwd: repoRoot,
      timeout: 120_000,
    });
    const tarball = (await readdir(dir)).find((n) => n.endsWith(".tgz"));
    assert.ok(tarball, "pnpm pack wrote a tarball");
    const packed = JSON.parse(
      tarEntry(await readFile(join(dir, tarball)), "package/package.json").toString("utf8"),
    );
    const store = JSON.parse(
      await readFile(join(repoRoot, "packages", "groveindex-store", "package.json"), "utf8"),
    );
    const root = JSON.parse(await readFile(join(repoRoot, "package.json"), "utf8"));
    assert.equal(packed.dependencies[STORE], store.version);
    assert.equal(packed.dependencies[STORE], root.version);
  } finally {
    await cleanup(dir);
  }
});
