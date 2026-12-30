import { bearer, keys } from "../helpers/access.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { LocalIndex } from "../../src/local.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import { type RunningServer, startServer } from "../../src/server.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const KEY_VAR = "GIDX_PUSH_CLI_KEY";
const KEY = bearer;

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const gidx = (args: string[], input?: string): Promise<Run> =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [join(ROOT, "src/cli.ts"), ...args, "--embedder", "scripted"],
      { cwd: ROOT, env: { ...process.env, [KEY_VAR]: KEY } },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    child.once("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input ?? "");
  });

// biome-ignore lint/suspicious/noExplicitAny: command output is asserted on field by field
type Data = Record<string, any>;

function suite(
  name: string,
  start: (dir: string) => Promise<{ args: string[]; stop: () => Promise<void> }>,
) {
  describe(name, () => {
    let dir: string;
    let target: string[] = [];
    let stop = async () => {};
    before(async () => {
      dir = await tempDir("push-cli");
      await mkdir(join(dir, "in"));
      const started = await start(dir);
      target = started.args;
      stop = started.stop;
    });
    after(async () => {
      await stop();
      await cleanup(dir);
    });

    const run = (args: string[], input?: string) => gidx([...args, ...target], input);
    const find = async (words: string): Promise<Data[]> => {
      const r = await run(["find", words, "--json"]);
      assert.equal(r.code, 0, r.stderr);
      return JSON.parse(r.stdout).hits;
    };

    test("markdown with frontmatter from a file, then unchanged, then removed", async () => {
      const file = join(dir, "in", "note.md");
      await writeFile(
        file,
        "---\nid: notes/swift\nvia: web-fetch\nsourceUri: https://example.test/swift\nfields:\n  folder: birds\n---\nSwifts sleep on the wing.\n",
      );
      const first = await run(["put", file]);
      assert.equal(first.code, 0, first.stderr);
      assert.equal(first.stdout.trim(), "put: 1 written, 0 unchanged");

      const hits = await find("swifts sleep wing");
      assert.equal(hits[0]?.id, "notes/swift");
      assert.equal(hits[0]?.provenance.origin, "push");
      assert.equal(hits[0]?.provenance.via, "web-fetch");

      const again = await run(["put", file, "--json"]);
      assert.deepEqual(JSON.parse(again.stdout).writtenIds, []);
      assert.equal((await run(["put", file])).stdout.trim(), "put: 0 written, 1 unchanged");

      const removed = await run(["remove", "notes/swift"]);
      assert.equal(removed.stdout.trim(), "removed: 1");
      assert.equal(
        (await find("swifts sleep wing")).some((h) => h.id === "notes/swift"),
        false,
      );
    });

    test("markdown from stdin takes --id; without an id it is refused", async () => {
      const r = await run(["put", "--id", "notes/stdin"], "Plain markdown about otters.");
      assert.equal(r.code, 0, r.stderr);
      assert.equal((await find("plain markdown otters"))[0]?.id, "notes/stdin");

      const dash = await run(
        ["put", "-", "--id", "notes/dash"],
        "---\nfields:\n  name: b\n---\nBody ferrets.",
      );
      assert.equal(dash.code, 0, dash.stderr);

      const none = await run(["put", "--json"], "No id anywhere.");
      assert.equal(none.code, 1);
      assert.equal(JSON.parse(none.stderr).error.code, "invalid_input");
    });

    test("--id takes the body as markdown whatever it starts with", async () => {
      const link = await run(
        ["put", "--id", "notes/link"],
        "[Skip to content](#main)\n# Kestrels\nKestrels hover over verges.",
      );
      assert.equal(link.code, 0, link.stderr);
      const brace = await run(["put", "--id", "notes/brace"], "{curly} herons wade.");
      assert.equal(brace.code, 0, brace.stderr);
      assert.equal((await find("kestrels hover verges"))[0]?.id, "notes/link");
      assert.equal((await find("curly herons wade"))[0]?.id, "notes/brace");
    });

    test("a frontmatter key outside the document is refused, on either backend", async () => {
      const r = await run(["put", "--json"], "---\nid: notes/t\ntitle: Swifts\n---\nSwifts.");
      assert.equal(r.code, 1);
      const error = JSON.parse(r.stderr).error;
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /title/);
    });

    test("canonical JSON: one document, an array, and JSONL", async () => {
      const one = await run(
        ["put"],
        JSON.stringify({ id: "j/one", markdown: "Lynx tracks in snow." }),
      );
      assert.equal(one.stdout.trim(), "put: 1 written, 0 unchanged");

      const text = join(dir, "in", "saved.png");
      await writeFile(text, "Saved result about badger setts.");
      const many = await run(
        ["put"],
        JSON.stringify([
          { id: "j/two", markdown: "Stoat in winter coat." },
          { id: "j/file", file: text, mediaType: "image/png" },
        ]),
      );
      assert.equal(many.stdout.trim(), "put: 2 written, 0 unchanged", many.stderr);

      const lines = await run(
        ["put"],
        `${JSON.stringify({ id: "j/l1", markdown: "Vole burrows." })}\n\n${JSON.stringify({ id: "j/l2", markdown: "Shrew nests." })}\n`,
      );
      assert.equal(lines.stdout.trim(), "put: 2 written, 0 unchanged", lines.stderr);

      const hits = await find("badger setts");
      assert.equal(hits.find((h) => h.id === "j/file")?.provenance.origin, "push");
      const removed = await run(["remove", "j/one", "j/two", "--json"]);
      assert.equal(JSON.parse(removed.stdout).removed, 2);
    });

    test("--format maps a firecrawl scrape and crawl, and a workiq result, to found documents", async () => {
      const fixtures = join(ROOT, "test", "fixtures", "formats");
      const offline = async (name: string): Promise<string> => {
        const text = (await readFile(join(fixtures, name), "utf8")).replace(
          "https://storage.example.com/shot.png",
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        );
        const file = join(dir, "in", name);
        await writeFile(file, text);
        return file;
      };

      const scrape = await run([
        "put",
        "--format",
        "firecrawl",
        await offline("firecrawl-scrape.json"),
        "--json",
      ]);
      assert.equal(scrape.code, 0, scrape.stderr);
      const crawl = await run([
        "put",
        "--format",
        "firecrawl",
        await offline("firecrawl-crawl.json"),
        "--json",
      ]);
      assert.equal(crawl.code, 0, crawl.stderr);
      const crawlIds: string[] = JSON.parse(crawl.stdout).writtenIds;
      assert.ok(crawlIds.length >= 3, crawl.stdout);

      const lighthouse = (await find("lantern room cleaned every spring")).find((h) =>
        JSON.stringify(h).includes("Lighthouse maintenance"),
      );
      assert.ok(lighthouse);
      assert.equal(lighthouse.fields.statusCode, 200);
      assert.equal(lighthouse.fields.title, "Lighthouse maintenance");
      const quarry = await find("granite quarry tours weekends");
      assert.ok(quarry.some((h) => h.fields?.title === "Quarry tours"));
      assert.ok(
        (await find("tidal calendar high water times")).some((h) => crawlIds.includes(h.id)),
      );

      const retrieve = await run([
        "put",
        "--format",
        "workiq",
        join(fixtures, "workiq-retrieve.json"),
      ]);
      assert.equal(retrieve.code, 0, retrieve.stderr);
      // A server reads a text blob in its sandbox, which test servers lack: this one is an image.
      const image = JSON.parse(await readFile(join(fixtures, "workiq-fetch-blob.json"), "utf8"));
      Object.assign(image.structuredContent, {
        blobName: "quay.png",
        contentType: "image/png",
        base64Content:
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      });
      const blobFile = join(dir, "in", "workiq-fetch-blob.json");
      await writeFile(blobFile, JSON.stringify(image));
      const blob = await run(["put", "--format", "workiq", blobFile]);
      assert.equal(blob.code, 0, blob.stderr);
      const budget = (await find("ferry timetable budget extra sailings"))[0];
      assert.ok(budget?.fields?.sensitivityLabel !== undefined, JSON.stringify(budget));
      assert.equal((await run(["remove", "quay.png"])).stdout.trim(), "removed: 1");
      const stdin = await run(
        ["put", "--format", "workiq"],
        await readFile(join(fixtures, "workiq-retrieve.json"), "utf8"),
      );
      assert.equal(stdin.code, 0, stdin.stderr);

      const removed = await run(["remove", lighthouse.id]);
      assert.equal(removed.stdout.trim(), "removed: 1");
      assert.equal(
        (await find("lantern room cleaned every spring")).some((h) => h.id === lighthouse.id),
        false,
      );

      const plain = await run(
        ["put", "--id", "notes/gone", "--json"],
        "Markdown about vanishing kiwis.",
      );
      assert.equal(plain.code, 0, plain.stderr);
      assert.equal((await run(["remove", "notes/gone"])).stdout.trim(), "removed: 1");
      assert.equal(
        (await find("vanishing kiwis")).some((h) => h.id === "notes/gone"),
        false,
      );
    });

    test("--format refuses an unknown name, --id, and a body that is not JSON", async () => {
      const unknown = await run(["put", "--format", "nope", "--json"], "{}");
      assert.equal(unknown.code, 1);
      assert.match(unknown.stderr + unknown.stdout, /invalid_input/);
      assert.match(unknown.stderr + unknown.stdout, /firecrawl/);
      const withId = await run(["put", "--format", "workiq", "--id", "x", "--json"], "{}");
      assert.equal(withId.code, 1);
      assert.match(withId.stderr + withId.stdout, /invalid_input/);
      const bad = await run(["put", "--format", "workiq", "--json"], "not json");
      assert.equal(bad.code, 1);
      assert.match(bad.stderr + bad.stdout, /invalid_input/);
    });

    test("a bad JSONL line is invalid_input naming the line", async () => {
      const r = await run(
        ["put", "--json"],
        `${JSON.stringify({ id: "b/1", markdown: "ok" })}\n{not json}\n`,
      );
      assert.equal(r.code, 1);
      const error = JSON.parse(r.stderr).error;
      assert.equal(error.code, "invalid_input");
      assert.match(error.message, /Line 2/);
    });
  });
}

test("gidx patch and remove select by ids or declared fields", async (t) => {
  const dir = await tempDir("patch-cli");
  t.after(() => cleanup(dir));
  const run = (args: string[], input?: string) => gidx([...args, "--folder", dir, "--json"], input);
  const put = await run(["put", "--id", "note"], "A kestrel");
  assert.equal(put.code, 0, put.stderr);
  const patch = await run(["patch", "note", "--fields", '{"folder":"birds"}']);
  assert.deepEqual(JSON.parse(patch.stdout), { patched: 1, queued: 0 });
  const mixed = await run(["remove", "note", "--where", "folder=birds"]);
  assert.equal(JSON.parse(mixed.stderr).error.code, "invalid_input");
  const update = await run([
    "patch",
    "--where",
    "folder=birds",
    "--fields",
    '{"folder":"private"}',
  ]);
  assert.deepEqual(JSON.parse(update.stdout), { patched: 1, queued: 0 });
  const removed = await run(["remove", "--where", "folder=private"]);
  assert.equal(JSON.parse(removed.stdout).removed, 1);
});

suite("gidx put and remove on a local index", async (dir) => ({
  args: ["--folder", dir],
  stop: async () => {},
}));

suite("gidx put and remove against a remote index", async (dir) => {
  const local = await LocalIndex.open({
    dir: join(dir, "index"),
    embedder: new ScriptedEmbedder(),
    fields: FOLDER_FIELDS,
  });
  const server: RunningServer = await startServer({
    indexes: [local],
    keys,
    host: "127.0.0.1",
  });
  return {
    args: ["--server", server.url, "--server-key-env", KEY_VAR],
    stop: async () => {
      await server.close();
      await local.close();
    },
  };
});
