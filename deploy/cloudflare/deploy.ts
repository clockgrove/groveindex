/**
 * Deploys the server beside its bucket: `npm run deploy -- [flags of wrangler deploy]`. It makes the
 * bucket if it is missing, reads where Cloudflare put it, and asks for the server in the same area.
 */
import { spawnSync } from "node:child_process";
import { unstable_readConfig } from "wrangler";
import { bucketArea } from "./bucket.ts";

const wrangler = (args: string[], quiet: boolean) =>
  spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], {
    encoding: "utf8",
    stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
  });

const { vars, r2_buckets } = unstable_readConfig(
  { config: "wrangler.jsonc" },
  { hideWarnings: true },
);
const bucket = r2_buckets.find(({ binding }) => binding === "INDEX")?.bucket_name;
if (!bucket) throw new Error("wrangler.jsonc has no bucket with the binding INDEX.");
const wanted = String(vars.SERVER_LOCATION ?? "");
const area = bucketArea(bucket, wanted, (...args) => {
  const { status, stdout, stderr } = wrangler(args, true);
  if (status !== 0) throw new Error(`${stdout}\n${stderr}`.trim());
  return stdout;
});
console.log(`The bucket "${bucket}" is in ${area}, so the server is asked for there.`);
if (wanted && wanted !== area) console.log(`SERVER_LOCATION names ${wanted}. It is not followed.`);
const { status } = wrangler(
  ["deploy", "--var", `SERVER_LOCATION:${area}`, ...process.argv.slice(2)],
  false,
);
process.exitCode = status ?? 1;
