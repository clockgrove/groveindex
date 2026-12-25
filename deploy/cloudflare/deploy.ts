/**
 * Deploys the server beside its bucket: `npm run deploy -- [flags of wrangler deploy]`. It makes the
 * bucket if it is missing, reads where Cloudflare put it, and asks for the server in the same area.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { unstable_readConfig } from "wrangler";
import { bucketArea } from "./bucket.ts";
import { imageProblem } from "./image.ts";
import { sizeProblem } from "./size.ts";
import { values } from "./src/plan.ts";

const wrangler = (args: string[], quiet: boolean) =>
  spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], {
    encoding: "utf8",
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });
const ask = (...args: string[]) => {
  const { status, stdout, stderr } = wrangler(args, true);
  if (status !== 0) throw new Error(`${stdout}\n${stderr}`.trim());
  return stdout;
};
const stop = (why: string): never => {
  console.error(why);
  process.exit(1);
};

const { vars, r2_buckets } = unstable_readConfig(
  { config: "wrangler.jsonc" },
  { hideWarnings: true },
);
const problem = imageProblem(readFileSync("Dockerfile", "utf8")) ?? sizeProblem(vars.SERVER_SIZE);
if (problem) stop(problem);
const bucket = r2_buckets.find(({ binding }) => binding === "INDEX")?.bucket_name;
if (!bucket) throw new Error("wrangler.jsonc has no bucket with the binding INDEX.");

/** The bucket's `location`: https://developers.cloudflare.com/api/resources/r2/subresources/buckets/methods/get/ */
async function located(): Promise<string | undefined> {
  const endpoint = String(vars.GROVEINDEX_COPY_ENDPOINT ?? "");
  const account = /^https:\/\/([0-9a-f]{32})\./.exec(endpoint)?.[1];
  if (!account) return;
  const { token } = JSON.parse(ask("auth", "token", "--json")) as { token?: string };
  const answer = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const { result } = (await answer.json()) as { result?: { location?: string } };
  return result?.location;
}

const wanted = String(vars.SERVER_LOCATION ?? "");
const area = await bucketArea(bucket, wanted, ask, located).catch((error: Error) =>
  stop(`${error.message}\nNothing was deployed. If you are not logged in: npx wrangler login`),
);
console.log(`The bucket "${bucket}" is in ${area}, so the server is asked for there.`);
if (wanted && wanted !== area) console.log(`SERVER_LOCATION names ${wanted}. It is not followed.`);
const { status } = wrangler(
  [
    "deploy",
    ...["--var", `SERVER_LOCATION:${area}`],
    // The settings a Durable Object may keep. It counts every other value as a secret.
    ...["--var", `GROVEINDEX_SETTINGS:${JSON.stringify(Object.fromEntries(values(vars)))}`],
    ...process.argv.slice(2),
  ],
  false,
);
process.exitCode = status ?? 1;
