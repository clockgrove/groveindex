import { type ChildProcess, fork } from "node:child_process";
import { extname } from "node:path";
import type { Timing } from "./work.ts";

let warned = false;

/**
 * A large IVF training job can occupy LanceDB's runtime for seconds at a time. Node
 * worker threads share the native runtime too. Give the build its own process and
 * let the OS favour saves. The caller keeps the folder's upkeep lock until exit.
 */
export async function buildIndex(
  dir: string,
  table: string,
  job: { column: string } | { refresh: boolean },
  inProcess?: () => Promise<void>,
): Promise<Timing | void> {
  const fallback = async () => {
    if (!inProcess) throw new Error("Index worker could not start");
    if (!warned) {
      warned = true;
      console.warn("Index worker could not start. Building the index in-process.");
    }
    return inProcess();
  };
  let child: ChildProcess;
  try {
    const worker = new URL("./vector-worker" + extname(import.meta.filename), import.meta.url);
    const args = "column" in job ? [job.column] : job.refresh ? ["--refresh"] : [];
    child = fork(worker, [dir, table, ...args], { execArgv: [] });
  } catch {
    return fallback();
  }

  return new Promise((resolve, reject) => {
    let started = false;
    let result: Timing | string | undefined;
    let failure: Error | undefined;
    child.on("message", (message: true | Timing | string) => {
      if (message === true) started = true;
      else result = message;
    });
    child.on("error", (error) => {
      failure = error;
    });
    child.once("close", (code, signal) => {
      if (!started) resolve(fallback());
      else if (typeof result === "string") reject(new Error(result));
      else if (failure) reject(failure);
      else if (code === 0 && result) resolve(result);
      else reject(new Error(`Index build ended without a result (${signal ?? code})`));
    });
  });
}
