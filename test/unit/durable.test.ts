import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import * as lancedb from "@lancedb/lancedb";
import { connectFolder } from "../../src/durable.ts";
import { openIndex } from "../../src/open-index.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { cleanup, cleanupLast, tempDir } from "../helpers/fixture.ts";

// CI's `check` job installs strace and sets this, so there it must run.
const required = process.env.GROVEINDEX_TEST_STRACE === "1";
const traces = spawnSync("strace", ["-f", "--seccomp-bpf", "true"]).status === 0;
const skip = traces || required ? false : "strace does not run here";

const PROGRAM = `
import { writeSync } from "node:fs";
import { LanceStore } from "./src/lance-store.ts";
import { openIndex } from "./src/open-index.ts";
import { ScriptedEmbedder } from "./src/scripted.ts";
const mark = (name) => writeSync(2, "MARK " + name + "\\n");
const [, dir] = process.argv;
const embedder = new ScriptedEmbedder();
const open = () => openIndex({ backend: "local", dir, collection: "notes", embedder, fields: {} });
let index = await open();
mark("create");
await index.put([{ id: "a", markdown: "green lantern" }, { id: "b", markdown: "red lamp" }]);
const early = await index.jobs();
await early.wait((await early.submit({ documents: [{ id: "d", markdown: "blue lantern" }] })).job);
await index.close();
// From here on the tables are opened, not made.
index = await open();
mark("commit");
await index.put({ id: "a", markdown: "red lantern" });
mark("remove");
await index.remove(["b"]);
const jobs = await index.jobs();
mark("submit");
const { job } = await jobs.submit({ documents: [{ id: "c", markdown: "blue lamp" }] });
mark("run");
await jobs.wait(job);
await index.close();
const store = await LanceStore.open(dir, { embedders: [embedder], fields: {} });
mark("record");
await store.recordEmbedders([{ id: "scripted", revision: "1", dimension: embedder.dimension }]);
await store.recordBuiltFrom("notes", { head: "v1", at: "today" });
mark("clear");
await store.reset({ keepVectors: false });
mark("end");
store.close();
`;

type Call = { name: string; path: string; to: string };

/** What each step of PROGRAM did to files, for an index at `dir`. */
async function traced(dir: string, log: string) {
  const calls = "openat,mkdir,rename,renameat,renameat2,link,linkat,unlink,unlinkat,rmdir,write";
  const run = spawnSync(
    "strace",
    [
      ...["-f", "--seccomp-bpf", "-y", "-s", "4096", "-e", "signal=none", "-o", log],
      ...["-e", `trace=fsync,fdatasync,${calls}`],
      ...[process.execPath, "--input-type=module", "-e", PROGRAM, dir],
    ],
    { cwd: join(import.meta.dirname, "../.."), encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stderr);
  const steps: Record<string, Call[]> = {};
  let step: Call[] = [];
  const begun = new Map<string, string>();
  for (const part of (await readFile(log, "utf8")).split("\n")) {
    // A call that another thread's interrupts is written in two parts.
    const [, thread = "", text = ""] = /^(\d+) +(.*)$/.exec(part) ?? [];
    if (text.endsWith("<unfinished ...>")) {
      begun.set(thread, text.slice(0, -"<unfinished ...>".length));
      continue;
    }
    const rest = /^<\.\.\. \w+ resumed>(.*)$/.exec(text)?.[1];
    const line = rest === undefined ? text : `${begun.get(thread)}${rest}`;
    const mark = /"MARK (\w+)/.exec(line)?.[1];
    if (mark) step = steps[mark] = [];
    if (/ = -1 /.test(line)) continue;
    const [, call = "", args = ""] = /^(\w+)\((.*)$/.exec(line) ?? [];
    if (/^f(data)?sync$/.test(call)) {
      step.push({ name: "sync", path: /<(.*?)>/.exec(args)?.[1] ?? "", to: "" });
      continue;
    }
    if (call === "openat" && !args.includes("O_CREAT")) continue;
    // A path can be relative to the open folder named before it.
    const [path = "", to = ""] = [...args.matchAll(/(?:<([^>]*)>, )?"([^"]*)"/g)].map((m) =>
      resolve(m[1] ?? "/", m[2]!),
    );
    step.push({ name: call.replace(/at2?$/, ""), path, to });
  }
  return steps;
}

/** The files and folders made under `root` that a power cut after `calls` could lose. */
function unsynced(calls: Call[], root: string, before: Call[] = []) {
  // SQLite opens its files as if to make them. One that an earlier step made is not new.
  const old = new Set(before.flatMap((c) => (c.name === "open" ? c.path : [])));
  // Whether a file's content is on the disk, and whether its or a folder's name is.
  const contents = new Map<string, boolean>();
  const names = new Map<string, boolean>();
  for (const { name, path, to } of calls) {
    if (!path.startsWith(root)) continue;
    if (name === "sync") {
      if (contents.has(path)) contents.set(path, true);
      for (const made of names.keys()) if (dirname(made) === path) names.set(made, true);
    } else if (name === "open") {
      if (old.has(path)) continue;
      contents.set(path, false);
      names.set(path, false);
    } else if (name === "mkdir") names.set(path, false);
    else if (name === "rename" || name === "link") {
      contents.set(to, contents.get(path) ?? true);
      names.set(to, false);
    }
    if (["rename", "unlink", "rmdir"].includes(name)) {
      contents.delete(path);
      names.delete(path);
    }
  }
  // A lock file, its journal and the ledger's shared memory hold nothing: one that a power cut
  // loses is made again.
  return [...new Set([...contents, ...names].flatMap(([path, done]) => (done ? [] : path)))].filter(
    (path) => !/\.lock(-journal)?$|-shm$/.test(path),
  );
}

test("a write is on the disk before it is answered", { skip }, async (t) => {
  const root = await tempDir("durable");
  t.after(() => cleanup(root));
  const dir = join(root, "new", "index");
  const { create, commit, remove, submit, run, record, clear } = await traced(
    dir,
    join(root, "trace"),
  );
  // A job goes on after its answer, so its steps are read together.
  const steps = { create, commit, remove, job: [...submit!, ...run!], record, clear };
  const before: Call[] = [];
  for (const [step, calls] of Object.entries(steps)) {
    assert.ok(
      calls!.some((c) => c.name !== "sync" && c.path.startsWith(dir)),
      `${step} is traced`,
    );
    assert.deepEqual(unsynced(calls!, root, before), [], step);
    before.push(...calls!);
  }
  // The ledger's own folder entry, and the documents a job was sent, which wait in the queue.
  assert.ok(create!.some((c) => c.name === "open" && c.path === join(dir, "ledger.db")));
  const inputs = join(dir, "queue");
  assert.ok(submit!.some((c) => c.name === "rename" && c.to.startsWith(inputs)));
  assert.deepEqual(
    unsynced(submit!, root).filter((p) => p.startsWith(inputs) || inputs.startsWith(p)),
    [],
    "what a job was sent",
  );
  const dropped = clear!.findLastIndex(
    (c) => /^(unlink|rmdir)$/.test(c.name) && /^[^/]+\.lance$/.test(relative(dir, c.path)),
  );
  assert.ok(dropped >= 0);
  assert.ok(
    clear!.slice(dropped).some((c) => c.name === "sync" && c.path === dir),
    "a cleared table can come back",
  );
});

test("a folder's connection sees another program's newest rows without reopening", async (t) => {
  const dir = await tempDir("durable-second");
  cleanupLast(t, dir);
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
    cwd: join(import.meta.dirname, "../.."),
    encoding: "utf8",
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(await table.countRows(), 2);
});

test("a folder's name can hold spaces, signs and any letters", async (t) => {
  const root = await tempDir("durable-names");
  t.after(() => cleanup(root));
  const names = ["my photos", "a#b", "100%", "a%20b", "日本語 é"];
  // Windows allows no such name.
  if (process.platform !== "win32") names.push("a?b");
  names.sort();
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
