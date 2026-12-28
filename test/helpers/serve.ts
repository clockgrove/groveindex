import { configFile } from "./access.ts";
import { spawn } from "node:child_process";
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
) {
  const config = await configFile();
  return start(
    t,
    ["--config", config, "--port", "0", "--embedder", "scripted", "--json", ...flags],
    env,
    root,
  );
}

/** Serves with no setting on the command line. */
export const serveEnv = (t: TestContext, env: NodeJS.ProcessEnv) => start(t, ["--json"], env);

async function start(t: TestContext, flags: string[], env: NodeJS.ProcessEnv, root = ".") {
  const child = spawn(process.execPath, [join(root, "src/gidx.ts"), "serve", ...flags], {
    env: { ...process.env, ...env },
  });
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
    return { url, child, closed };
  } finally {
    clearTimeout(timer);
  }
}
