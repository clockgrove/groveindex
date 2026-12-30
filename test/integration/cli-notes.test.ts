import { bearer, configFile } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { syncSource } from "../../src/sync-source.ts";
import { folderSource } from "../../src/folder.ts";
import { createKey } from "../../src/keys.ts";
import { closeIndex, openSurfaceIndex } from "../../src/surface.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const WRITE_VAR = "GIDX_NOTES_WRITE";
const READ_VAR = "GIDX_NOTES_READ";
const STALE = /^note: the index is stale/m;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const gidx = (args: string[], extraEnv: Record<string, string> = {}): Promise<Run> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      ["src/cli.ts", ...args],
      { cwd: ROOT, env: { ...process.env, ...extraEnv } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : 1;
        resolve({ code, stdout, stderr });
      },
    );
  });

const common = (folder: string) => ["--folder", folder, "--embedder", "scripted"];

async function batch(folder: string, name: string, ids: string[]): Promise<string> {
  const file = join(folder, name);
  await writeFile(
    file,
    ids.map((id) => JSON.stringify({ id, markdown: `lantern ${id}` })).join("\n"),
  );
  return file;
}

async function startServe(args: string[]): Promise<{ server: ChildProcess; url: string }> {
  const server = spawn(process.execPath, ["src/cli.ts", "serve", "--port", "0", ...args], {
    cwd: ROOT,
    env: { ...process.env, [WRITE_VAR]: bearer },
  });
  const url = await new Promise<string>((resolve, reject) => {
    let out = "";
    server.stdout?.on("data", (d: Buffer) => {
      out += d.toString();
      const m = /^GroveIndex server at (\S+)$/m.exec(out);
      if (m?.[1] !== undefined) resolve(m[1]);
    });
    server.once("exit", () => reject(new Error(`server exited: ${out}`)));
  });
  return { server, url };
}

describe("stale note locally", () => {
  let folder: string;
  before(async () => {
    folder = await tempDir("cli-notes");
  });
  after(() => cleanup(folder));

  test("stale note: an index filled only by put never prints it", async () => {
    const dir = join(folder, "put-only");
    await mkdir(dir);
    const file = await batch(folder, "put.jsonl", ["a", "b"]);
    const put = await gidx(["put", file, "--index", dir, "--embedder", "scripted"]);
    assert.equal(put.code, 0, put.stderr);
    const found = await gidx(["find", "lantern", "--index", dir, "--embedder", "scripted"]);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, /^1\. /m);
    assert.doesNotMatch(found.stdout, STALE);
  });

  test("stale note: a folder that changed since indexing still prints it", async () => {
    const dir = join(folder, "built");
    await mkdir(dir);
    await writeFile(join(dir, "one.md"), "red lantern");
    const c = common(dir);
    assert.equal((await gidx(["index", ...c])).code, 0);
    const fresh = await gidx(["find", "lantern", ...c]);
    assert.doesNotMatch(fresh.stdout, STALE);
    await writeFile(join(dir, "two.md"), "green lantern");
    const found = await gidx(["find", "lantern", ...c]);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, STALE);
  });

  test("stale note: a folder build that never finished still prints it", async () => {
    const dir = join(folder, "unfinished");
    await mkdir(dir);
    await writeFile(join(dir, "one.md"), "red lantern");
    await writeFile(join(dir, "two.md"), "green lantern");
    const index = await openSurfaceIndex({ folder: dir, embedder: "scripted" });
    try {
      const { fields } = await index.describe();
      const files = folderSource(dir, { sidecarFields: fields });
      let loads = 0;
      // The run stops while the second file is read, as `gidx index` does when it is killed.
      const interrupted = {
        ...files,
        load: (...a: Parameters<typeof files.load>) => {
          if (++loads > 1) throw new Error("interrupted");
          return files.load(...a);
        },
      };
      await assert.rejects(syncSource(index, interrupted, { batch: 1 }), /interrupted/);
    } finally {
      await closeIndex(index);
    }
    const c = common(dir);
    const s = await gidx(["status", ...c, "--json"]);
    assert.equal(s.code, 0, s.stderr);
    const status = JSON.parse(s.stdout);
    assert.equal(status.builtFrom, null);
    assert.equal(status.documents, 1);
    const found = await gidx(["find", "lantern", ...c]);
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, /^1\. /m);
    assert.match(found.stdout, STALE);
  });
});

describe("stale note through a server", () => {
  let folder: string;
  let server: ChildProcess;
  let url = "";
  before(async () => {
    folder = await tempDir("cli-notes-serve");
    ({ server, url } = await startServe([
      "--folder",
      join(folder, "served"),
      "--embedder",
      "scripted",
      "--config",
      await configFile(),
    ]));
  });
  after(async () => {
    server?.kill("SIGTERM");
    if (server) await once(server, "close");
    await cleanup(folder);
  });

  test("stale note: an index filled only by put never prints it", async () => {
    const r = ["--server", url, "--server-key-env", WRITE_VAR, "--embedder", "scripted"];
    const file = await batch(folder, "put.jsonl", ["a", "b"]);
    const put = await gidx(["put", file, ...r], { [WRITE_VAR]: bearer });
    assert.equal(put.code, 0, put.stderr);
    const found = await gidx(["find", "lantern", ...r], { [WRITE_VAR]: bearer });
    assert.equal(found.code, 0, found.stderr);
    assert.match(found.stdout, /^1\. /m);
    assert.doesNotMatch(found.stdout, STALE);
  });

  test("status through a server does not ask the client to install models", async () => {
    const models = await tempDir("cli-notes-models");
    try {
      const r = ["--server", url, "--server-key-env", WRITE_VAR, "--embedder", "scripted"];
      const s = await gidx(["status", ...r, "--models", models], { [WRITE_VAR]: bearer });
      assert.equal(s.code, 0, s.stderr);
      assert.match(s.stdout, /^backend: server$/m);
      assert.doesNotMatch(s.stdout, /^baseline /m);
      assert.doesNotMatch(s.stdout, /run gidx setup/);
      assert.doesNotMatch(s.stdout, /^speech model: /m);
    } finally {
      await cleanup(models);
    }
  });
});

describe("filtered key through a server", () => {
  let folder: string;
  let served: string;
  let server: ChildProcess;
  let url = "";
  const reader = createKey({
    scope: "read",
    label: "reader",
    baseFilter: [{ field: "ext", op: "=", value: "png" }],
  });
  before(async () => {
    folder = await tempDir("cli-notes-filter");
    served = join(folder, "served");
    await mkdir(served);
    await writeFile(join(served, "lamp.png"), "red lantern");
    const config = join(folder, "server.json");
    const writer = createKey({ scope: "write", label: "writer" });
    await writeFile(config, JSON.stringify({ keys: [writer.entry, reader.entry] }));
    ({ server, url } = await startServe([...common(served), "--config", config]));
    process.env[WRITE_VAR] = writer.secret;
  });
  after(async () => {
    server?.kill("SIGTERM");
    if (server) await once(server, "close");
    delete process.env[WRITE_VAR];
    await cleanup(folder);
  });

  test("filtered key: a write it cannot see changes nothing it learns", async () => {
    const r = ["--server", url, "--folder", served, "--embedder", "scripted"];
    const write = { [WRITE_VAR]: process.env[WRITE_VAR] ?? "" };
    const read = { [READ_VAR]: reader.secret };
    const indexed = await gidx(["index", ...r, "--server-key-env", WRITE_VAR], write);
    assert.equal(indexed.code, 0, indexed.stderr);

    const ask = async (more: string[] = []) => {
      const run = await gidx(
        ["find", "lantern", ...r, "--server-key-env", READ_VAR, ...more],
        read,
      );
      assert.equal(run.code, 0, run.stderr);
      return run.stdout;
    };
    const before_ = JSON.parse(await ask(["--json"]));
    assert.equal(before_.fresh, false);
    assert.equal(before_.indexes[0].builtFrom, null);

    const hidden = join(folder, "hidden.jsonl");
    await writeFile(hidden, JSON.stringify({ id: "secret.txt", markdown: "lantern secret" }));
    const put = await gidx(["put", hidden, ...r, "--server-key-env", WRITE_VAR], write);
    assert.equal(put.code, 0, put.stderr);
    await writeFile(join(served, "extra.md"), "another lantern");

    const after_ = JSON.parse(await ask(["--json"]));
    const learned = (x: typeof before_) => [
      x.fresh,
      x.indexes.map((i: { fresh: boolean; builtFrom: unknown; fromSource?: boolean }) => [
        i.fresh,
        i.builtFrom,
        i.fromSource,
      ]),
    ];
    assert.deepEqual(learned(after_), learned(before_));
    assert.ok(after_.hits.every((h: { id: string }) => !h.id.startsWith("secret")));
    assert.doesNotMatch(await ask(), STALE);
  });
});
