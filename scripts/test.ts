/**
 * Run units by default, --integration for integration tests or --all for both.
 * --changed-from=<commit> adds integration files changed since the supplied base to the units.
 * Explicit files or globs take precedence. Pass other arguments through to node --test.
 *
 * `--bucket` runs only the files that use a bucket, and `--no-bucket` only the others. With
 * BENCH_CLOUDFLARE_API_TOKEN and BENCH_CLOUDFLARE_ACCOUNT_ID set, as CI has them, the bucket is one
 * of that account, made if it is missing. Else it is the one test/helpers/bucket.ts reads from the
 * environment.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { globSync, mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflare } from "../bench/container/r2.ts";

const BUCKET = "groveindex-tests";
const DAY_S = 86_400;

/** The environment of the tests, with the account's bucket in it. */
async function withBucket(token: string, account: string) {
  const r2 = cloudflare({ token, account });
  const keys = await r2.keys();
  // The one bucket is shared by every run: each test has a place of its own in it.
  await r2.bucket(BUCKET, "wnam");
  // A test removes what it wrote. What a killed one left goes after a day.
  const after = { condition: { type: "Age", maxAge: DAY_S } };
  const rule = {
    id: "leftovers",
    enabled: true,
    conditions: { prefix: "" },
    deleteObjectsTransition: after,
    abortMultipartUploadsTransition: after,
  };
  const path = `${r2.at}/r2/buckets/${BUCKET}/lifecycle`;
  const ruled = await r2.call(path, { rules: [rule] }, { method: "PUT" });
  if (ruled.status !== 200) throw new Error(`The bucket's lifecycle failed with ${ruled.failure}`);
  if (process.env.GITHUB_ACTIONS)
    for (const value of Object.values(keys)) console.log(`::add-mask::${value}`);
  return { ...keys, GROVEINDEX_TEST_BUCKET: BUCKET, GROVEINDEX_TEST_ENDPOINT: r2.endpoint };
}

const given = process.argv.slice(2);
const only = given.includes("--bucket");
const base = given.find((a) => a.startsWith("--changed-from="))?.slice("--changed-from=".length);
const filterBucket = only || given.includes("--no-bucket");
const args = given.filter(
  (a) =>
    !["--bucket", "--no-bucket", "--integration", "--all"].includes(a) &&
    !a.startsWith("--changed-from="),
);
const isFile = (a: string) => !a.startsWith("-") && /\.[cm]?[jt]s$/.test(a);

function suites() {
  const units = "test/unit/**/*.test.ts";
  const integrations = "test/integration/**/*.test.ts";
  if (base !== undefined) {
    if (!/^[a-f0-9]{40}$/.test(base)) throw new Error("Expected a full base commit");
    // Without rename detection a move includes its destination, even from outside the suite.
    const changed = execFileSync(
      "git",
      [
        "diff",
        "--name-only",
        "-z",
        "--no-renames",
        "--diff-filter=AMT",
        base,
        "HEAD",
        "--",
        "test/integration",
      ],
      { encoding: "utf8" },
    );
    return [units, ...changed.split("\0").filter((path) => path.endsWith(".test.ts"))];
  }
  if (given.includes("--integration")) return [integrations];
  if (given.includes("--all") || filterBucket) return [units, integrations];
  return [units];
}

const explicit = args.some(isFile);
let files = explicit ? args : [...args, ...suites()];
if (filterBucket) {
  const uses = (file: string) => readFileSync(file, "utf8").includes('"../helpers/bucket.ts"');
  files = files.flatMap((a) => {
    if (!isFile(a)) return [a];
    const matches = globSync(a);
    if (explicit && !matches.length) throw new Error(`Could not find '${a}'`);
    return matches.filter((file) => uses(file) === only).sort();
  });
  // With no files Node would discover and run the entire tree.
  if (!files.some(isFile)) {
    if (explicit) throw new Error("No explicit test files match the bucket selection");
    process.exit(0);
  }
}
const { BENCH_CLOUDFLARE_API_TOKEN: token, BENCH_CLOUDFLARE_ACCOUNT_ID: account } = process.env;
if (only && process.env.GITHUB_ACTIONS && !(token && account)) {
  console.log(
    "::error::These tests need the secrets BENCH_CLOUDFLARE_API_TOKEN and BENCH_CLOUDFLARE_ACCOUNT_ID.",
  );
  process.exit(1);
}
const env: NodeJS.ProcessEnv = {
  ...process.env,
  ...(base && !filterBucket && { GROVEINDEX_TEST_CHANGE: "1" }),
  ...(token && account && (await withBucket(token, account))),
};
// The tests get the bucket's keys, not the account's token.
delete env.BENCH_CLOUDFLARE_API_TOKEN;
delete env.BENCH_CLOUDFLARE_ACCOUNT_ID;
// Each failure is printed as it happens, and all of them again at the end.
const reporters = ["spec", new URL("./failures.ts", import.meta.url).href].flatMap((reporter) => [
  `--test-reporter=${reporter}`,
  "--test-reporter-destination=stdout",
]);
// Share compiled modules across test files and their Node children for this run.
using cache = mkdtempDisposableSync(join(tmpdir(), "gidx-test-"));
env.NODE_COMPILE_CACHE = cache.path;
function run(selection: string[]) {
  const result = spawnSync(
    process.execPath,
    ["--test", "--test-concurrency=2", ...reporters, ...selection],
    { stdio: "inherit", env },
  );
  if (result.status !== 0) process.exitCode = result.status ?? 1;
}

// In CI this file can hit its deadline while competing with three other files.
// Both changed-file and bucket selections already list individual integration paths.
const vector = "test/integration/vector-index.test.ts";
if (!explicit && files.includes(vector)) {
  files = files.filter((file) => file !== vector);
  // The last CI shard has less work after removing this file. Node would
  // always put a singleton on the first shard, so assign it explicitly.
  const shard = args.find((arg) => arg.startsWith("--test-shard="));
  const [part, total] = shard?.slice("--test-shard=".length).split("/") ?? [];
  if (!shard || Number(part) === Number(total)) {
    run([...args.filter((arg) => arg !== shard), vector]);
  }
}
if (files.some(isFile)) run(files);
