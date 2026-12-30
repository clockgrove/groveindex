import { syncBuiltinESMExports } from "node:module";
import type { TimerOptions } from "node:timers";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isMainThread } from "node:worker_threads";

// The MCP session uses stdio. Its workers can inherit --import too.
if (
  isMainThread &&
  process.argv[1] === fileURLToPath(new URL("../../src/cli.ts", import.meta.url)) &&
  process.argv[2] === "mcp"
) {
  const { ASK_MS } = await import("../../src/ledger-lock.ts");

  // AbortSignal.timeout uses a separate native clock from performance.now().
  const now = performance.now.bind(performance);
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const sleep = timers.setTimeout;
  let offset = 0;
  let deadline: AbortController | undefined;
  performance.now = () => now() + offset;
  AbortSignal.timeout = (ms) => {
    if (ms !== 10_000 || offset) return timeout(ms);
    deadline = new AbortController();
    return AbortSignal.any([timeout(ms), deadline.signal]);
  };

  timers.setTimeout = <T = void>(ms?: number, value?: T, options?: TimerOptions) => {
    if (ms === ASK_MS && deadline) {
      if (!offset) {
        offset = 12_000;
        deadline.abort(new DOMException("Deadline expired", "TimeoutError"));
      } else {
        // Only release the starter once the client has retried with an expired deadline.
        process.stderr.write("election retried after 12000 ms\n");
        deadline = undefined;
      }
    }
    return sleep<T>(ms, value, options);
  };
  syncBuiltinESMExports();
}
