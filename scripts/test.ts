/**
 * Runs the test suite: `pnpm test` runs every test/**\/*.test.ts file, and `pnpm test <file>...`
 * runs only the files it is given. Any other argument is passed to node --test as an option, with
 * its value, so `pnpm test --test-name-pattern heron` still runs the whole suite. A file is an
 * argument naming a .ts or .js file or glob.
 */
import { spawnSync } from "node:child_process";

const args = process.argv.slice(2);
const isFile = (a: string) => !a.startsWith("-") && /\.[cm]?[jt]s$/.test(a);
const files = args.some(isFile) ? args : [...args, "test/**/*.test.ts"];
const run = spawnSync(process.execPath, ["--test", "--test-concurrency=2", ...files], {
  stdio: "inherit",
});
process.exit(run.status ?? 1);
