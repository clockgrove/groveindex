import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { connectFolder } from "../src/durable.ts";
import { openIndex } from "../src/open-index.ts";
import { ScriptedEmbedder } from "../src/scripted.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";

// CI's `check` job installs strace and sets this, so there it must run.
const required = process.env.GROVEINDEX_TEST_STRACE === "1";
const traces = spawnSync("strace", ["-f", "true"]).status === 0;
const skip = traces || required ? false : "strace does not run here";

const PROGRAM = `
import { writeSync } from "node:fs";
import { openIndex } from "./src/open-index.ts";
import { ScriptedEmbedder } from "./src/scripted.ts";
const mark = (name) => writeSync(2, "MARK " + name + "\\n");
const index = await openIndex({
  backend: "local", dir: process.argv[1], collection: "notes", embedder: new ScriptedEmbedder(), fields: {},
});
mark("create");
await index.put({ id: "a", markdown: "green lantern" });
mark("commit");
await index.put({ id: "a", markdown: "red lantern" });
const jobs = await index.jobs();
mark("job");
const { job } = await jobs.submit({ documents: [{ id: "b", markdown: "blue lamp" }] });
mark("end");
await jobs.wait(job);
await index.close();
`;

/** The paths each step of PROGRAM synced, for an index at `dir`. */
async function synced(dir: string, log: string) {
  const run = spawnSync(
    "strace",
    [
      ...[
        "-f",
        "--seccomp-bpf",
        "-y",
        "-e",
        "trace=fsync,fdatasync,write",
        "-e",
        "signal=none",
        "-o",
        log,
      ],
      ...[process.execPath, "--input-type=module", "-e", PROGRAM, dir],
    ],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const steps: Record<string, string[]> = {};
  let step: string[] = [];
  for (const line of (await readFile(log, "utf8")).split("\n")) {
    const mark = /"MARK (\w+)/.exec(line)?.[1];
    if (mark) step = steps[mark] = [];
    const path = /f(?:data)?sync\(\d+<(.*?)>/.exec(line)?.[1];
    if (path) step.push(path);
  }
  return steps;
}

test("a write is on the disk before it is answered", { skip }, async (t) => {
  const root = await tempDir("durable");
  t.after(() => cleanup(root));
  const dir = join(root, "new", "index");
  const steps = await synced(dir, join(root, "trace"));
  const some = (step: string, path: string) =>
    assert.ok(
      steps[step]?.some(
        (p) => p.startsWith(dir) && new RegExp(`^${path}$`).test(p.slice(dir.length)),
      ),
      `${step}: ${path} is not among ${steps[step]?.join(" ")}`,
    );
  // The tables that hold documents are named by their embedder.
  for (const step of ["create", "commit"])
    for (const file of ["data/\\S+", "data", "_versions/\\S+manifest\\S*", "_versions"])
      some(step, `/\\w+_scripted_\\w+\\.lance/${file}`);
  // The store's folder names its tables, and the folders made for it name each other.
  for (const folder of [dir, join(root, "new"), root])
    assert.ok(steps.create?.includes(folder), `${folder} is not synced`);
  for (const path of ["ingest", "ingest/inputs", "ingest/inputs/\\w+", "ingest/inputs/\\w+/\\S+"])
    some("job", `/${path}`);
  some("job", "/ingest\\.lance/_versions");
});

test("a folder's connection sees another program's newest rows without reopening", async (t) => {
  const dir = await tempDir("durable-second");
  t.after(() => cleanup(dir));
  const db = await connectFolder(lancedb, dir);
  t.after(() => db.close());
  const table = await db.createTable("t", [{ key: "a" }]);
  const write = `
    import * as lancedb from "@lancedb/lancedb";
    import { connectFolder } from "./src/durable.ts";
    const table = await (await connectFolder(lancedb, process.argv[1])).openTable("t");
    await table.add([{ key: "b" }]);
  `;
  assert.equal(await table.countRows(), 1);
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", write, dir], {
    cwd: join(import.meta.dirname, ".."),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(await table.countRows(), 2);
});

test("a folder's name can hold spaces, signs and any letters", async (t) => {
  const root = await tempDir("durable-names");
  t.after(() => cleanup(root));
  const names = ["my photos", "a#b", "100%", "a%20b", "a?b", "日本語 é"].sort();
  for (const name of names) {
    const open = () =>
      openIndex({
        backend: "local",
        dir: join(root, name),
        collection: "notes",
        embedder: new ScriptedEmbedder(),
        fields: {},
      });
    const index = await open();
    await index.put({ id: "a", markdown: "green lantern" });
    await index.close();
    const again = await open();
    assert.equal((await again.find({ words: "lantern" })).hits[0]?.id, "a", name);
    await again.close();
  }
  // Nothing is made beside them, such as a folder named by an encoded path.
  assert.deepEqual((await readdir(root)).sort(), names);
});
