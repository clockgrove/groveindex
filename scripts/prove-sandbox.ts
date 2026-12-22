import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GroveIndexError } from "../src/errors.ts";
import { inServer, runSandbox, serverScope } from "../src/sandbox.ts";

test("server scope follows only the request", async () => {
  const inside = serverScope(async () => {
    await Promise.resolve();
    return inServer();
  });
  assert.equal(inServer(), false);
  assert.equal(await inside, true);
});

test("a non-root parser has empty environment, private scratch, no host files or network", async () => {
  const probe = `
    const fs = require("node:fs");
    const net = require("node:net");
    fs.writeFileSync("private", "test", {flag:"wx"});
    const client = net.connect(80, "127.0.0.1");
    client.on("connect", () => process.exit(1));
    client.on("error", (error) => {
      console.log(JSON.stringify({
        uid: process.getuid(), env: process.env, cwd: process.cwd(),
        passwordFile: fs.existsSync("/etc/passwd"), network: error.code,
        input: fs.readFileSync("/input.mp4","utf8")
      }));
    });
  `;
  process.env.GROVEINDEX_TEST_SIGNING_KEY = "parent-only";
  try {
    for (const input of ["one", "two"]) {
      const result = await runSandbox(process.execPath, ["-e", probe], {
        input: Buffer.from(input),
      });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(JSON.parse(Buffer.from(result.stdout).toString()), {
        uid: process.getuid?.(),
        env: {},
        cwd: "/tmp",
        passwordFile: false,
        network: "ENETUNREACH",
        input,
      });
    }
  } finally {
    delete process.env.GROVEINDEX_TEST_SIGNING_KEY;
  }
});

test("the deadline kills the parser and fails its item", async () => {
  await assert.rejects(
    runSandbox(process.execPath, ["-e", "for (;;) {}"], { timeoutMs: 500 }),
    (e) =>
      e instanceof GroveIndexError &&
      e.code === "decode_failed" &&
      e.details.reason === "timed out",
  );
});

test("the address space cap terminates an oversized parser with a typed error", async () => {
  await assert.rejects(
    runSandbox(
      process.execPath,
      ["-e", "try { Buffer.alloc(3 * 1024 ** 3) } catch { process.exit(0) }"],
      { timeoutMs: 5000 },
    ),
    (e) =>
      e instanceof GroveIndexError &&
      e.code === "decode_failed" &&
      e.details.reason === `terminated (${128 + constants.signals.SIGSYS})`,
  );
});

test("cumulative allocations hit the hard address space limit and fail with decode_failed", async () => {
  for (const status of [1, 0]) {
    const probe = `
    const { writeSync } = require("node:fs");
    const retained = [];
    try {
      for (let i = 0; i < 32; ++i) retained.push(Buffer.allocUnsafeSlow(96 * 1024 ** 2));
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      writeSync(2, "ENOMEM");
      process.exit(${status});
    }
  `;
    await assert.rejects(
      runSandbox(process.execPath, ["-e", probe], { timeoutMs: 5000 }),
      (e) =>
        e instanceof GroveIndexError &&
        e.code === "decode_failed" &&
        e.details.reason === "out of memory" &&
        e.cause === "ENOMEM",
    );
  }
});

test("caught 3 GiB allocation cannot return success", async () => {
  const args = [
    "-e",
    `
      const { writeSync } = require("node:fs");
      writeSync(2, "allocating\\n");
      try {
        Buffer.alloc(3 * 1024 ** 3);
      } catch (error) {
        writeSync(2, error.name + "\\n");
      }
      writeSync(2, "continued\\n");
    `,
  ];
  const limit = 2 * 1024 ** 3;
  const control = spawnSync(
    "/usr/bin/prlimit",
    [`--as=${limit}:${limit}`, process.execPath, ...args],
    { env: {}, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL" },
  );
  assert.equal(control.status, 0, control.stderr);
  assert.equal(control.stderr, "allocating\nRangeError\ncontinued\n");

  await assert.rejects(runSandbox(process.execPath, args, { timeoutMs: 5000 }), (error) => {
    assert.ok(error instanceof GroveIndexError);
    assert.equal(error.code, "decode_failed");
    assert.equal(error.details.reason, `terminated (${128 + constants.signals.SIGSYS})`);
    assert.deepEqual(error.cause, { stderr: "allocating\n", stdoutBytes: 0 });
    return true;
  });
});

const reasonIs = (reason: string) => (e: unknown) =>
  e instanceof GroveIndexError && e.code === "decode_failed" && e.details.reason === reason;

test("an input path is bound read-only and leaves the file as it was", async () => {
  const dir = await mkdtemp(join(tmpdir(), "prove-input-"));
  try {
    const path = join(dir, "talk.mp4");
    await writeFile(path, "original");
    const probe = `
      const fs = require("node:fs");
      let code;
      try { fs.writeFileSync("/input.mp4", "changed") } catch (e) { code = e.code }
      console.log(fs.readFileSync("/input.mp4", "utf8"), code);
    `;
    const run = await runSandbox(process.execPath, ["-e", probe], { input: { path } });
    assert.match(Buffer.from(run.stdout).toString(), /^original (EROFS|EACCES)\n$/);
    assert.equal(await readFile(path, "utf8"), "original");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a parser may not write more than its limit, in one file or in many", async () => {
  const write = (files: number, bytes: number) => `
    const fs = require("node:fs");
    for (let i = 0; i < ${files}; i++) fs.writeFileSync("/frames/" + i, Buffer.alloc(${bytes}));
  `;
  const run = async (files: number, bytes: number, maxOutputBytes: number) => {
    const outputDir = await mkdtemp(join(tmpdir(), "prove-output-"));
    try {
      return await runSandbox(process.execPath, ["-e", write(files, bytes)], {
        outputDir,
        maxOutputBytes,
        timeoutMs: 20_000,
      });
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  };
  assert.equal((await run(4, 1000, 4000)).code, 0);
  await assert.rejects(run(5, 1000, 4000), reasonIs("output limit exceeded"));
  await assert.rejects(run(1, 5000, 4000), reasonIs("output limit exceeded"));
});

test("an abort kills the parser and rejects with its reason", async () => {
  const stop = new AbortController();
  const reason = new Error("no longer wanted");
  setTimeout(() => stop.abort(reason), 300);
  const began = performance.now();
  await assert.rejects(
    runSandbox(process.execPath, ["-e", "for (;;) {}"], { signal: stop.signal }),
    (e) => e === reason,
  );
  assert.ok(performance.now() - began < 5000);
});
