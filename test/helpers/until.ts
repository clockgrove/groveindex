import { setTimeout as sleep } from "node:timers/promises";

/** Resolves once `done` says so, and fails when that takes longer than anything here should. */
export async function until(done: () => Promise<boolean>, limitMs = 60_000): Promise<void> {
  const end = performance.now() + limitMs;
  while (!(await done())) {
    if (performance.now() > end) throw new Error(`Not done after ${limitMs} ms.`);
    await sleep(10);
  }
}
