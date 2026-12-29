import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { openIndex } from "../src/open-index.ts";

export function observeStarts() {
  const exits = new Map<number, Promise<unknown[]>>();
  const starts = channel("child_process");
  const watch = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (child.pid && child.spawnargs.some((arg) => arg.endsWith("shared-process.ts"))) {
        child.once("disconnect", () => child.ref());
        exits.set(child.pid, once(child, "exit"));
      }
    });
  };
  starts.subscribe(watch);
  return { exits, stop: () => starts.unsubscribe(watch) };
}

if (import.meta.main) {
  const observer = observeStarts();
  const index = await openIndex(JSON.parse(process.argv[2]!));
  const pid = (await index.status()).shared!.pid;
  process.send!({ pid, starter: observer.exits.has(pid), description: await index.describe() });
  process.on("message", async (action) => {
    if (action === "put") process.send!(await index.put({ id: "a", markdown: "red lantern" }));
    if (action === "find") process.send!((await index.find({ words: "lantern" })).hits[0]?.id);
    if (action === "close") {
      await index.close();
      process.send!((await observer.exits.get(pid)) ?? []);
      process.disconnect();
    }
  });
}
