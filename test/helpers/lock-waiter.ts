import { join } from "node:path";
import { hold } from "../../src/ledger-lock.ts";
import { until } from "./until.ts";

/** Another process has the first place in line behind our lock. */
export function queuedAt(dir: string, name: "step" | "publish" | "delete") {
  return until(async () => {
    const turn = hold(join(dir, `${name}.wait.lock`));
    turn?.release();
    return !turn;
  });
}
