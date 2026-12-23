/**
 * Ends the Dockerfile with the image this configuration needs, and stops a deploy whose store is in
 * another bucket than the one it makes. Wrangler runs it on each deploy.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { unstable_readConfig } from "wrangler";

const { vars, r2_buckets } = unstable_readConfig(
  { config: "wrangler.jsonc" },
  { hideWarnings: true },
);
const store = /^s3:\/\/([^/]+)/.exec(String(vars.GROVEINDEX_STORE ?? ""))?.[1];
const bucket = r2_buckets.find(({ binding }) => binding === "INDEX")?.bucket_name;
const endpoint = URL.parse(String(vars.GROVEINDEX_STORE_ENDPOINT ?? ""));
const inR2 = endpoint?.hostname.endsWith(".r2.cloudflarestorage.com");
if (inR2 && store && bucket && store !== bucket) {
  console.error(
    `GROVEINDEX_STORE is in the bucket "${store}", but this deploy makes "${bucket}". In wrangler.jsonc, set GROVEINDEX_STORE to s3://${bucket}/index, or bucket_name to ${store}.`,
  );
  process.exit(1);
}
const embedder = String(vars.GROVEINDEX_EMBEDDER ?? "");
const image = embedder === "" || embedder === "siglip2" ? "full" : "slim";
const dockerfile = readFileSync("Dockerfile", "utf8");
const chosen = dockerfile.replace(/^FROM (full|slim)$/m, `FROM ${image}`);
if (chosen !== dockerfile) writeFileSync("Dockerfile", chosen);
console.log(`GroveIndex image: ${image}`);
