import { fork } from "node:child_process";
import { extname } from "node:path";
import type { Timing } from "./work.ts";

/**
 * A large IVF training job can occupy LanceDB's runtime for seconds at a time. Node
 * worker threads share the native runtime too. Give the build its own process and
 * leave processors for saves. The caller keeps the folder's upkeep lock until exit.
 */
export function buildVector(dir: string, table: string, column: string): Promise<Timing> {
  return new Promise((resolve, reject) => {
    const worker = new URL("./vector-worker" + extname(import.meta.filename), import.meta.url);
    const child = fork(worker, [dir, table, column], {
      execArgv: [],
      env: {
        ...process.env,
        LANCE_CPU_THREADS: "1",
        TOKIO_WORKER_THREADS: "1",
        RAYON_NUM_THREADS: "1",
      },
    });
    let result: Timing | string | undefined;
    child.once("message", (message: Timing | string) => {
      result = message;
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (typeof result === "string") reject(new Error(result));
      else if (code === 0 && result) resolve(result);
      else reject(new Error(`Vector index build ended without a result (${signal ?? code})`));
    });
  });
}
