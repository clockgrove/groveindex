import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawnSync } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { convert } from "@clockgrove/groveconvert";
import type { MediaSource } from "@clockgrove/groveconvert/media";
import { FOLDER_FIELDS } from "../../src/folder.ts";
import { sandboxRunner } from "../../src/media.ts";
import { processMemory } from "../../src/memory.ts";
import { openForTexts, readDocument } from "../../src/parser.ts";
import { canonicalizePut } from "../../src/push.ts";
import { OpenSandbox, runSandbox, serverScope, turn } from "../../src/sandbox.ts";
import { pdf } from "../helpers/documents.ts";
import { testSandboxPuts } from "../helpers/put-sandbox.ts";
import { until, within } from "../helpers/until.ts";

// CI's `check` job allows the sandbox and sets this, so there it must start.
const required = process.env.GROVEINDEX_TEST_SANDBOX === "1";
const starts =
  spawnSync("unshare", [
    ...["--user", "--map-current-user", "--net", "bwrap", "--unshare-user", "--disable-userns"],
    ...["--ro-bind", "/", "/", "true"],
  ]).status === 0;
const skip = starts || required ? false : "this machine does not let the sandbox start";
const read = (markdown: string, id = "note", timeoutMs?: number) =>
  serverScope(() => readDocument({ markdown }, id), { timeoutMs });

const LONG = "word ".repeat(10_000);

/** Holds the answers to long texts back until `gate` opens, as if each took that long. */
function hold(t: TestContext) {
  const gate = Promise.withResolvers<void>();
  const { ask } = OpenSandbox.prototype;
  const asked = t.mock.method(
    OpenSandbox.prototype,
    "ask",
    async function (this: OpenSandbox, ...args: Parameters<typeof ask>) {
      const answer = await ask.apply(this, args);
      const { text } = args[0] as { text: string };
      if (text.length >= LONG.length) {
        // Only a long text outlasts the measured time to start a process.
        t.mock.timers.tick(30_000);
        await gate.promise;
      }
      return answer;
    },
  );
  return { gate, asked };
}

test("a process opened ahead reads the next text, and a new one follows it after a quiet minute", {
  skip,
}, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const asked = t.mock.method(OpenSandbox.prototype, "ask");
  const used = () => [...new Set(asked.mock.calls.map((call) => call.this as OpenSandbox))];
  await serverScope(() => openForTexts());
  assert.equal(used().length, 1);
  await read("one");
  await read("two");
  assert.equal(used().length, 1, "no text waited for a process");
  t.mock.timers.tick(60_000);
  assert.equal(used()[0]?.closed, true, "one that has read texts ends");
  await asked.mock.calls.at(-1)?.result;
  await read("three");
  assert.equal(used().length, 2, "the third text was read by the one that was waiting");
});

test("texts share a sandbox, and one that fails fails alone", { skip }, async (t) => {
  const { gate, asked } = hold(t);
  const used = () => new Set(asked.mock.calls.map((call) => call.this)).size;
  const odd = "a\u2028b\u2029c";
  const { cut } = await read(`# One\n\nfirst ${odd}`, odd);
  assert.ok(cut?.views.some((view) => view.text?.includes("first")));
  assert.ok((await read("second")).cut);
  assert.equal(used(), 1, "the second text waits for no process");

  await assert.rejects(read("word ".repeat(500_000), "long", 1), {
    code: "decode_failed",
    message: /timed out/,
  });
  assert.ok((await read("third")).cut);
  assert.equal(used(), 2, "the one that was stopped is replaced");

  // Its process is gone by the time the next text comes, goes while it is asked, or still answers it.
  const last = asked.mock.calls.at(-1)!.this as unknown as {
    closed: boolean;
    child: { pid: number; kill(s: string): void };
  };
  const score = await readFile(`/proc/${last.child.pid}/oom_score_adj`, "utf8");
  assert.equal(score, "1000\n", "the kernel ends it before the server");
  last.child.kill("SIGKILL");
  assert.ok((await read("fourth")).cut);
  await until(async () => last.closed);
  assert.ok((await read("fifth")).cut);

  t.mock.timers.enable({ apis: ["setTimeout"] });
  const before = used();
  const together = await Promise.all(["a", "b", "c"].map((text) => read(`text ${text}`)));
  for (const [i, { cut: made }] of together.entries())
    assert.ok(made?.views.some((view) => view.text?.includes(`text ${"abc"[i]}`)));
  assert.equal(used(), before, "texts sent together start no process");

  const long = read(LONG, "long");
  await Promise.all(["d", "e"].map((text) => read(text)));
  gate.resolve();
  await long;
  assert.equal(used(), before + 1, "the texts a long one held up share a new process");
});

/** Observe real launches, including one-shot workers that never use OpenSandbox.ask. */
function parserStarts(t: TestContext) {
  const children: ChildProcess[] = [];
  const events = channel("child_process");
  const record = (event: unknown) => {
    children.push((event as { process: ChildProcess }).process);
  };
  events.subscribe(record);
  t.after(() => {
    events.unsubscribe(record);
  });
  return () => children.filter((child) => child.spawnargs.includes("/app/src/parser-worker.ts"));
}

test("inline text bytes reuse the Markdown process", { skip }, async (t) => {
  await read("warm");
  const starts = parserStarts(t);
  const asked = t.mock.method(OpenSandbox.prototype, "ask");
  await read("first");
  for (const mediaType of ["text/plain", "text/markdown"]) {
    for (const text of ["%PDF-1.7 on the hinges", String.raw`{\rtf1\ansi brass hinges}`]) {
      const bytes = Buffer.from(text).toString("base64");
      const { source } = await serverScope(() =>
        canonicalizePut({ id: "note", mediaType, bytes }, FOLDER_FIELDS),
      );
      assert.equal(source.text?.trim(), text);
    }
  }
  assert.equal(asked.mock.callCount(), 5);
  assert.equal(new Set(asked.mock.calls.map((call) => call.this)).size, 1);
  assert.equal(starts().length, 0);
});

test("inline text bytes preserve conversion results", { skip }, async () => {
  for (const mediaType of ["text/plain", "text/markdown"]) {
    const invalid = Buffer.from("\ufeff---\ntitle: [\n---\n# Tide\n\n**High** at noon");
    for (const input of [
      Buffer.from("# Caf\xe9\n\n**Tides**", "latin1"),
      invalid,
      Buffer.from("\ufeff# Harbour\n\nLow at dusk", "utf16le"),
    ]) {
      const doc = { id: "note", mediaType, bytes: input.toString("base64") };
      const push = async () => {
        const { source, loaded, warnings } = await canonicalizePut(doc, FOLDER_FIELDS);
        return { text: source.text, views: loaded.views, warnings };
      };
      const expected = await push();
      assert.ok(expected.views.length);
      if (input === invalid && mediaType === "text/markdown")
        assert.equal(expected.warnings[0]?.code, "frontmatter_invalid");
      assert.deepEqual(await serverScope(push), expected);
    }
  }
});

test("inline text timeout after sandbox startup fails the put", { skip }, async () => {
  assert.ok((await read("warm")).cut);
  const bytes = Buffer.from("word ".repeat(500_000)).toString("base64");
  await assert.rejects(
    serverScope(
      () => canonicalizePut({ id: "slow", bytes, mediaType: "text/plain" }, FOLDER_FIELDS),
      { timeoutMs: 1 },
    ),
    { code: "decode_failed", message: /timed out/ },
  );
});

test("a failed replacement cannot send a started text to the parent", { skip }, async (t) => {
  assert.ok((await read("warm")).cut);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = import.meta.filename;
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  });
  const { ask } = OpenSandbox.prototype;
  t.mock.method(
    OpenSandbox.prototype,
    "ask",
    function (this: OpenSandbox, ...args: Parameters<typeof ask>) {
      const answer = ask.apply(this, args);
      if (this.answered) this.close();
      return answer;
    },
  );
  const bytes = Buffer.from("harbour").toString("base64");
  await assert.rejects(
    serverScope(() =>
      canonicalizePut({ id: "note", bytes, mediaType: "text/plain" }, FOLDER_FIELDS),
    ),
    { code: "decode_failed", message: /was closed/ },
  );
});

test("other pushed formats get separate processes", { skip }, async (t) => {
  await read("warm");
  const starts = parserStarts(t);
  const bytes = Buffer.from(String.raw`{\rtf1\ansi brass hinges}`).toString("base64");
  for (const [mediaType, path] of [
    ["application/rtf", undefined],
    ["text/plain", "note.txt"],
  ] as const) {
    const { source } = await serverScope(() =>
      canonicalizePut({ id: "file", mediaType, bytes }, FOLDER_FIELDS, {}, undefined, path),
    );
    assert.equal(source.text?.trim(), "brass hinges");
  }
  assert.deepEqual(
    starts().map((child) => child.spawnargs.at(-1)),
    ["/app/src/parser-worker.ts", "/app/src/parser-worker.ts"],
  );
});

const readPdf = (bytes: Uint8Array) =>
  serverScope(() => readDocument({ bytes, hints: { mediaType: "application/pdf" } }, "file"));

test("a server's parser has the memory for a PDF of many pages", { skip }, async () => {
  const pages = Array.from({ length: 30 }, (_, n) => `Page ${n} of a report`);
  const { document } = await readPdf(pdf(pages));
  for (const page of pages) assert.ok(document.markdown.includes(page), page);
});

test("a PDF that needs too much memory fails alone", { skip }, async () => {
  // Its one page is the same 64 MiB of spaces, 32 times.
  const spaces = deflateSync(Buffer.alloc(64 * 1024 ** 2, " "));
  const huge = Buffer.concat([
    Buffer.from(`%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents [${"4 0 R ".repeat(32)}] >> endobj
4 0 obj << /Filter /FlateDecode /Length ${spaces.length} >> stream
`),
    spaces,
    Buffer.from("\nendstream endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n"),
  ]);
  const [refused, other] = await Promise.allSettled([
    readPdf(new Uint8Array(huge)),
    readPdf(pdf(["another file"])),
  ]);
  assert.equal(refused.status, "rejected");
  assert.equal(refused.reason.code, "decode_failed");
  assert.match(refused.reason.message, /too much memory|out of memory/);
  assert.equal(other.status, "fulfilled");
});

test("work past what fits in memory waits, and its time limit does not run", {
  skip,
}, async (t) => {
  const outputDir = await mkdtemp(join(tmpdir(), "room-"));
  t.after(() => rm(outputDir, { recursive: true }));
  const room = Math.max(1, Math.floor(processMemory() / (4 * 1024 ** 3)));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const sound = () =>
    sandboxRunner(process.execPath)({
      input: { bytes: new Uint8Array() },
      args: () => ["-e", ""],
      outputDir,
      maxOutputBytes: 1024,
      timeoutMs: 5_000,
    });
  let finished = 0;
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const recordings = Array.from({ length: room }, () =>
    turn(async () => {
      const result = await sound();
      finished++;
      await release.promise;
      return result;
    }),
  );
  const pages = Array.from({ length: room }, (_, i) =>
    runSandbox(
      process.execPath,
      [
        "-e",
        `
      fs.writeFileSync("/frames/page-${i}", "");
      const timer = setInterval(() => {
        if (fs.existsSync("/frames/release")) clearInterval(timer);
      }, 10);
    `,
      ],
      { outputDir, timeoutMs: 5_000 },
    ),
  );
  const starts = parserStarts(t);
  const file = readPdf(pdf(["one line"]));
  assert.equal((await within(sound(), "the sound of a search takes no turn")).code, 0);
  await until(async () => finished === room);
  // A page spends more than its entire limit waiting for a turn.
  t.mock.timers.tick(6_000);
  release.resolve();
  for (const result of await Promise.all(recordings)) assert.equal(result.code, 0);
  try {
    await until(async () => (await readdir(outputDir)).length === room);
    assert.equal(starts().length, 0, "a file waits behind recordings and pages");
  } finally {
    await writeFile(join(outputDir, "release"), "");
  }
  for (const result of await Promise.all(pages)) assert.equal(result.code, 0);
  await file;
  assert.ok(starts().length > 0);
});

test("FFmpeg's output is checked to be regular files", { skip }, async (t) => {
  // Node stands in for FFmpeg. It leaves a link or a folder.
  const run = async (script: string, input: MediaSource = { bytes: new Uint8Array() }) => {
    const outputDir = await mkdtemp(join(tmpdir(), "output-"));
    t.after(() => rm(outputDir, { recursive: true }));
    const result = await sandboxRunner(process.execPath)({
      input,
      args: () => ["-e", script],
      outputDir,
      maxOutputBytes: 1024,
      timeoutMs: 20_000,
    });
    return { ...result, outputDir };
  };
  const link = `fs.symlinkSync("/input.mp4", "/frames/even.mov")`;
  const folder = `fs.mkdirSync("/frames/a/b", { recursive: true }); fs.chmodSync("/frames/a", 0)`;
  for (const script of [link, folder, `${link}; process.exit(1)`])
    await assert.rejects(run(script), { code: "decode_failed", message: /regular files/ });
  const { outputDir } = await run(`fs.writeFileSync("/frames/even.mov", "sound")`);
  const next = { path: join(outputDir, "even.mov") };
  const copy = `fs.copyFileSync("/input.mp4", "/frames/out")`;
  assert.equal(await readFile(join((await run(copy, next)).outputDir, "out"), "utf8"), "sound");
  await symlink(next.path, join(outputDir, "link"));
  await assert.rejects(run(copy, { path: join(outputDir, "link") }), { code: "decode_failed" });
});

test("a run ends once every process in its sandbox has", { skip }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = `const at = Date.now(); for (;;) fs.writeFileSync("/frames/late", String(Date.now() - at));`;
  const start = `child_process.spawn("/parser", ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore" }).unref();
    while (!fs.existsSync("/frames/late"));`;
  for (const how of ["ends", "time limit", "cancel"]) {
    const outputDir = await mkdtemp(join(tmpdir(), "late-"));
    t.after(() => rm(outputDir, { recursive: true }));
    const abort = new AbortController();
    const done = sandboxRunner(process.execPath)({
      input: { bytes: new Uint8Array() },
      args: () => ["-e", how === "ends" ? start : `${start} for (;;);`],
      outputDir,
      maxOutputBytes: 1024,
      timeoutMs: 20_000,
      signal: abort.signal,
    });
    const late = join(outputDir, "late");
    if (how === "ends") await done;
    else {
      await until(async () => (await readdir(outputDir)).includes("late"));
      if (how === "cancel") abort.abort(new Error("cancelled"));
      else t.mock.timers.tick(20_000);
      await assert.rejects(done, how === "cancel" ? /cancelled/ : /timed out/);
    }
    const before = await stat(late, { bigint: true });
    await pause(200);
    assert.equal((await stat(late, { bigint: true })).mtimeNs, before.mtimeNs, how);
  }
});

test("a long text that starts the sandbox holds no other up", { skip }, async (t) => {
  const { gate, asked } = hold(t);
  // Ends the process an earlier test left open.
  await assert.rejects(read("word ".repeat(500_000), "ended", 1), { code: "decode_failed" });
  asked.mock.resetCalls();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const long = ["first", "second"].map((id) => read(LONG, id));
  await read("short");
  gate.resolve();
  await Promise.all(long);
  assert.equal(new Set(asked.mock.calls.map((call) => call.this)).size, 3);
});

test("a canonical document can be the text that starts the sandbox", { skip }, async () => {
  // Ends the process an earlier test left open.
  await assert.rejects(read("word ".repeat(500_000), "ended", 1), { code: "decode_failed" });
  const canonical = await convert(Buffer.from("A red lantern."), { name: "note.md" });
  const { cut } = await serverScope(() => readDocument({ canonical }, "note"));
  assert.ok(cut?.views.some((view) => view.text?.includes("lantern")));
});

test("an answer never reaches another text", { skip }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "stray-"));
  t.after(() => rm(dir, { recursive: true }));
  const open = async (stray: string) => {
    const worker = join(dir, "worker.mjs");
    await writeFile(
      worker,
      `import { createInterface } from "node:readline";
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      let asked = 0;
      for await (const line of createInterface({ input: process.stdin })) {
        const [id, question] = line.split(" ");
        const text = JSON.parse(Buffer.from(question, "base64").toString());
        const answer = id + " " + JSON.stringify("answer to " + text) + "\\n";
        if (++asked === 1) process.stdout.write(answer);
        else { ${stray} }
      }`,
    );
    return new OpenSandbox(process.execPath, ["/worker.mjs"], {
      runtime: { files: [[worker, "/worker.mjs"]], links: [] },
    });
  };
  for (const [what, stray] of Object.entries({
    "a line before its answer": `process.stdout.write("stray\\n"); await wait(100); process.stdout.write(answer);`,
    "a line with its answer": `process.stdout.write(answer + "stray\\n");`,
    "a line after its answer": `process.stdout.write(answer); await wait(20); process.stdout.write("stray\\n");`,
    "an answer to another": `process.stdout.write(answer.replace(id, crypto.randomUUID()));`,
    "an answer that is no JSON": `process.stdout.write(id + " {\\n");`,
  })) {
    const sandbox = await open(stray);
    assert.equal(await sandbox.ask("A"), "answer to A");
    const answers = [];
    for (const text of ["B", "C", "D"]) {
      const answer = await sandbox.ask(text).catch(() => undefined);
      assert.ok(answer === undefined || answer === `answer to ${text}`, `${what}: ${answer}`);
      answers.push(answer);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(sandbox.closed, `${what} closes it`);
    assert.equal(answers.at(-1), undefined, what);
  }
});

test("an open sandbox does not keep a process alive", { skip, timeout: 60_000 }, async () => {
  const script = `
    const { readDocument } = await import("./src/parser.ts");
    const { serverScope } = await import("./src/sandbox.ts");
    const { cut } = await serverScope(() => readDocument({ markdown: "text" }, "note"));
    console.log(cut.views.length);
  `;
  const began = Date.now();
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--input-type=module",
    "-e",
    script,
  ]);
  assert.match(stdout, /^\d+\n$/);
  assert.ok(Date.now() - began < 50_000, "it would close after a minute");
});

test("a server reads pushed files for a model it cannot measure in the sandbox, as many at once as have a turn", {
  skip,
  timeout: 120_000,
}, async () => {
  const model = { window: 1000, count: (input: string) => input.length };
  const turns = Math.max(1, Math.floor(processMemory() / (4 * 1024 ** 3)));
  const bytes = new Uint8Array(Buffer.from("The harbour is quiet at night."));
  const read = await serverScope(() =>
    Promise.all(
      Array.from({ length: turns }, (_, i) =>
        readDocument({ bytes, hints: { mediaType: "text/plain" } }, `file-${i}`, model),
      ),
    ),
  );
  assert.equal(read.length, turns);
  for (const { document } of read) assert.match(JSON.stringify(document), /harbour is quiet/);
});

testSandboxPuts(starts || required);
