import assert from "node:assert/strict";
import { cp, readdir, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { main } from "../../src/cli.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { statusFor } from "../../src/routes.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { GroveIndexClient } from "../../src/client.ts";
import { bearer } from "../helpers/access.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";
import { serveProcess } from "../helpers/serve.ts";
import { until } from "../helpers/until.ts";

const made: string[] = [];
let whole: string;
let state: string;

async function dir(name: string) {
  const path = await tempDir(name);
  made.push(path);
  return path;
}

async function gidx(folder: string, ...args: string[]) {
  let stdout = "";
  let stderr = "";
  const common = ["--folder", folder, "--embedder", "scripted", "--state", state, "--json"];
  const exit = await main([...common, ...args], {
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
  });
  return exit === 0 ? JSON.parse(stdout) : JSON.parse(stderr).error;
}

before(async () => {
  whole = await dir("damaged-index");
  state = await dir("damaged-index-state");
  await writeFile(join(whole, "a.md"), "a granite bridge");
  await writeFile(join(whole, "b.md"), "a brick tower");
  await gidx(whole, "index");
});

after(() => cleanup(...made));

/** A copy of the folder with every file under `<table>.lance/<part>` harmed. */
async function harmed(table: string, part: string, harm: (file: string) => Promise<void>) {
  const folder = await dir("damaged-index-copy");
  await cp(whole, folder, { recursive: true, preserveTimestamps: true });
  const name = (await readdir(join(folder, ".gidx"))).find((entry) => entry.startsWith(table));
  const root = join(folder, ".gidx", name!, part);
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) await harm(join(entry.parentPath, entry.name));
  }
  return folder;
}

const HARMS = {
  missing: (file: string) => rm(file),
  overwritten: (file: string) => writeFile(file, "junk"),
  "cut short": async (file: string) => truncate(file, (await readFile(file)).length >> 1),
};

const PLACES = [
  ["documents_", "_versions"],
  ["documents_", "data"],
  ["documents_", "_indices"],
  ["vectors", "data"],
  ["index_format", "_versions"],
] as const;

for (const [table, part] of PLACES) {
  it(`a rebuild recovers ${table} with damaged ${part}`, async () => {
    for (const [how, harm] of Object.entries(HARMS)) {
      const folder = await harmed(table, part, harm);
      const { written, code, message } = await gidx(folder, "index", "--rebuild");
      assert.equal(written, 2, `${how}: ${code} ${message}`);
      const { hits, fresh } = await gidx(folder, "find", "granite");
      assert.equal(hits[0].id, "a.md", how);
      assert.equal(fresh, true, how);
    }
  });
}

it("a damaged index says so, without the path, and how to recover", async () => {
  for (const [part, harm] of [
    ["_versions", HARMS.overwritten],
    ["data", HARMS.missing],
  ] as const) {
    const folder = await harmed("documents_", part, harm);
    const error = await gidx(folder, "find", "granite");
    assert.equal(error.code, "store_corrupt");
    assert.match(error.hint, /gidx index --rebuild/);
    assert.match(error.details.table, /^documents_/);
    assert.ok(!JSON.stringify(error).includes(folder));
  }
  assert.equal(statusFor("store_corrupt"), 500);
});

it("a server without a copy goes on, and its status and errors say what to do", async (t) => {
  const index = await dir("damaged-index-served");
  const server = await serveProcess(t, ["--index", index], {});
  const client = new GroveIndexClient({ url: server.url, key: bearer, retries: 0 });
  await client.put([{ id: "a", markdown: "a granite bridge" }]);
  assert.equal((await client.status()).damaged, undefined);
  const table = (await readdir(index)).find((name) => name.startsWith("documents_"))!;
  // Searches read the text's index, and the status does not.
  const indexes = join(index, table, "_indices");
  for (const entry of await readdir(indexes, { recursive: true, withFileTypes: true }))
    if (entry.isFile()) await rm(join(entry.parentPath, entry.name));
  let damaged: { table: string; hint: string } | undefined;
  await until(async () => {
    const failure = { code: "store_corrupt", hint: /gidx index --rebuild/ };
    await assert.rejects(client.find({ words: "granite" }), failure);
    ({ damaged } = await client.status());
    return damaged !== undefined;
  });
  assert.equal(`${damaged!.table}.lance`, table);
  assert.match(damaged!.hint, /gidx index --rebuild/);
  assert.equal(server.child.exitCode, null);
});

it("closing tolerates a table that a failed read still uses", async () => {
  const store = await LanceStore.open(await dir("damaged-index-close"), {
    fields: {},
    embedders: [new ScriptedEmbedder(8)],
  });
  const closed: string[] = [];
  const refusal = "The same native value cannot be borrowed mutably while another borrow is active";
  const table = (name: string, message?: string) => ({
    close() {
      closed.push(name);
      if (message !== undefined) throw new Error(message);
    },
  });
  const { tables } = store as unknown as { tables: Map<string, unknown> };
  tables.set("busy", table("busy", refusal));
  tables.set("idle", table("idle"));
  store.close();
  assert.deepEqual(closed, ["busy", "idle"]);
  tables.set("broken", table("broken", "disk failure"));
  assert.throws(() => store.close(), /disk failure/);
});

it("docs/errors.md lists every code with its status", async () => {
  const docs = await readFile(join(import.meta.dirname, "../../docs/errors.md"), "utf8");
  const source = await readFile(join(import.meta.dirname, "../../src/errors.ts"), "utf8");
  const codes = [...source.matchAll(/^ {2}\| "(\w+)"/gm)].map((match) => match[1]!);
  assert.ok(codes.length > 25);
  const listed = [...docs.matchAll(/^\| `(\w+)` +\| (\d{3}) /gm)].map((match) => match.slice(1));
  assert.deepEqual(listed.map(([code]) => code).toSorted(), codes.toSorted());
  for (const [code, status] of listed) assert.equal(statusFor(code as never), Number(status), code);
});
