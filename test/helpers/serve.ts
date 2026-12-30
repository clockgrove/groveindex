import { configFile } from "./access.ts";
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import type { TestContext } from "node:test";

export async function serveCli(t: TestContext, flags: string[], env: NodeJS.ProcessEnv = {}) {
  return (await serveProcess(t, flags, env)).url;
}

/** `root` is the folder of the package that serves, when it is another release's. */
export async function serveProcess(
  t: TestContext,
  flags: string[],
  env: NodeJS.ProcessEnv,
  root = ".",
  clock = false,
) {
  const config = await configFile();
  return start(
    t,
    ["--config", config, "--port", "0", "--embedder", "scripted", "--json", ...flags],
    env,
    root,
    clock,
  );
}

/** Serves with no setting on the command line. */
export const serveEnv = (t: TestContext, env: NodeJS.ProcessEnv) => start(t, ["--json"], env);

async function start(
  t: TestContext,
  flags: string[],
  env: NodeJS.ProcessEnv,
  root = ".",
  clock = false,
) {
  const preload = clock ? ["--import", new URL("./copy-clock.ts", import.meta.url).href] : [];
  const child = spawn(
    process.execPath,
    [...preload, join(root, "src/gidx.ts"), "serve", ...flags],
    {
      env: { ...process.env, ...env },
      stdio: clock ? ["pipe", "pipe", "pipe", "ipc"] : ["pipe", "pipe", "pipe"],
    },
  ) as ChildProcessWithoutNullStreams;
  const closed = once(child, "close");
  let errors = "";
  let output = "";
  t.after(async () => {
    const { exitCode, signalCode } = child;
    child.kill();
    await closed;
    // Set in Node 26, and not yet in its types.
    if ((t as { passed?: boolean }).passed) return;
    const end = exitCode ?? signalCode;
    const failed = output.split("\n").filter((line) => line.includes('"failure"'));
    t.diagnostic(
      `its server ${end === null ? "was up" : `had ended (${end})`}; it said: ${[errors, ...failed.slice(-5)].join("\n")}`,
    );
  });
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const address = Promise.withResolvers<string>();
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("\n")) address.resolve(output);
  });
  child.once("exit", () => address.reject(new Error(errors)));
  // A server that has its first copy in a bucket to write answers once all of it is there.
  const timer = setTimeout(
    () => address.reject(new Error("Timed out waiting for gidx serve")),
    180_000,
  );
  try {
    const { url } = JSON.parse((await address.promise).split("\n", 1)[0]!) as { url: string };
    const copyClock = async (
      command: "step" | "expire" | "expireAfterStep" | "idle" | "looks" | "silence",
    ) => {
      const answer = once(child, "message");
      child.send(command);
      const [error] = await answer;
      if (error) throw new Error(error);
    };
    return { url, child, closed, copyClock };
  } finally {
    clearTimeout(timer);
  }
}
