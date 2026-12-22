import { configFile } from "./access.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";

export async function serveCli(t: TestContext, flags: string[], env: NodeJS.ProcessEnv = {}) {
  return (await serveProcess(t, flags, env)).url;
}

export async function serveProcess(t: TestContext, flags: string[], env: NodeJS.ProcessEnv) {
  const child = spawn(
    process.execPath,
    [
      "src/cli.ts",
      "serve",
      "--config",
      await configFile(),
      "--port",
      "0",
      "--embedder",
      "scripted",
      "--json",
      ...flags,
    ],
    { env: { ...process.env, ...env } },
  );
  const closed = once(child, "close");
  t.after(async () => {
    child.kill();
    await closed;
  });
  let errors = "";
  child.stderr.on("data", (chunk) => {
    errors += chunk;
  });
  const address = Promise.withResolvers<string>();
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
    if (output.includes("\n")) address.resolve(output);
  });
  child.once("exit", () => address.reject(new Error(errors)));
  const timer = setTimeout(
    () => address.reject(new Error("Timed out waiting for gidx serve")),
    30000,
  );
  try {
    const { url } = JSON.parse((await address.promise).split("\n", 1)[0]!) as { url: string };
    return { url, child, closed };
  } finally {
    clearTimeout(timer);
  }
}
