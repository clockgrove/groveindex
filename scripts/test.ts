/**
 * Runs the test suite: `pnpm test` runs every test/**\/*.test.ts file, and `pnpm test <file>...`
 * runs only the files (or node --test options) it is given.
 */
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const files = args.some((a) => !a.startsWith("-")) ? args : [...args, "test/**/*.test.ts"];
const run = spawnSync(process.execPath, ["--test", "--test-concurrency=2", ...files], {
  stdio: "inherit",
});
process.exit(run.status ?? 1);
