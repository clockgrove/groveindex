import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { configFile } from "./helpers/access.ts";
import { cleanupLast, tempDir } from "./helpers/fixture.ts";

const copy = ["--copy", "s3://bucket/index", "--copy-endpoint", "http://127.0.0.1:1"];

test("the folder a server with a copy makes is open to its own account alone", {
  timeout: 120_000,
  skip: process.platform === "win32" && "a folder on Windows has no mode",
}, async (t) => {
  const root = await tempDir("private-folder");
  cleanupLast(t, root);
  const config = await configFile();
  // The usual one, which the commands inherit.
  const before = process.umask(0o022);
  t.after(() => void process.umask(before));
  /** Runs a command whose bucket cannot be reached until it ends. */
  const run = async (...args: string[]) => {
    const child = spawn(process.execPath, ["src/gidx.ts", ...args, ...copy], {
      env: { ...process.env, AWS_ACCESS_KEY_ID: "key", AWS_SECRET_ACCESS_KEY: "secret" },
      stdio: "ignore",
    });
    t.after(() => child.kill());
    const [code] = await once(child, "close");
    assert.equal(code, 1, "the bucket cannot be reached");
  };
  const mode = async (...path: string[]) =>
    ((await stat(join(root, ...path))).mode & 0o777).toString(8);
  const serve = ["serve", "--config", config, "--port", "0", "--embedder", "scripted", "--index"];
  await mkdir(join(root, "there"));
  await chmod(join(root, "there"), 0o755);

  await Promise.all([
    run(...serve, join(root, "above", "writer")),
    run(...serve, join(root, "follower"), "--follow"),
    run("adopt", "--index", join(root, "adopted")),
    run(...serve, join(root, "there")),
  ]);
  assert.equal(await mode("above", "writer"), "700");
  assert.equal(await mode("follower"), "700");
  assert.equal(await mode("adopted"), "700");
  // What is there already keeps its access, and so does a folder above.
  assert.equal(await mode("there"), "755");
  assert.notEqual(await mode("above"), "700");
});
