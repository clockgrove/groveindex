/**
 * Runs the test suite: `pnpm test` runs every test/**\/*.test.ts file, and `pnpm test <file>...`
 * runs only the files it is given. Any other argument is passed to node --test as an option, with
 * its value, so `pnpm test --test-name-pattern heron` still runs the whole suite. A file is an
 * argument naming a .ts or .js file or glob.
 *
 * `--bucket` runs only the files that use a bucket, and `--no-bucket` only the others. With
 * BENCH_CLOUDFLARE_API_TOKEN and BENCH_CLOUDFLARE_ACCOUNT_ID set, as CI has them, the bucket is one
 * of that account, made if it is missing. Else it is the one test/helpers/bucket.ts reads from the
 * environment.
 */
import { spawnSync } from "node:child_process";
import { globSync, readFileSync } from "node:fs";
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
const args = given.filter((a) => a !== "--bucket" && a !== "--no-bucket");
const isFile = (a: string) => !a.startsWith("-") && /\.[cm]?[jt]s$/.test(a);
let files = args.some(isFile) ? args : [...args, "test/**/*.test.ts"];
if (args.length < given.length) {
  const uses = (file: string) => readFileSync(file, "utf8").includes('"./helpers/bucket.ts"');
  files = files.flatMap((a) =>
    isFile(a)
      ? globSync(a)
          .filter((file) => uses(file) === only)
          .sort()
      : [a],
  );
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
const run = spawnSync(
  process.execPath,
  ["--test", "--test-concurrency=2", ...reporters, ...files],
  { stdio: "inherit", env },
);
process.exit(run.status ?? 1);
