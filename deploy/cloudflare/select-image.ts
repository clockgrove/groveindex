/**
 * Ends the Dockerfile with the image this configuration needs. Stops a deploy whose images are older
 * than the template needs, or whose copy is in another bucket than the one it makes. Wrangler runs
 * it on each deploy, before it changes anything.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { unstable_readConfig } from "wrangler";
import { imageProblem } from "./image.ts";

const dockerfile = readFileSync("Dockerfile", "utf8");
const problem = imageProblem(dockerfile);
if (problem) {
  console.error(problem);
  process.exit(1);
}

const { vars, r2_buckets } = unstable_readConfig(
  { config: "wrangler.jsonc" },
  { hideWarnings: true },
);
const store = /^s3:\/\/([^/]+)/.exec(String(vars.GROVEINDEX_COPY ?? ""))?.[1];
const bucket = r2_buckets.find(({ binding }) => binding === "INDEX")?.bucket_name;
const endpoint = URL.parse(String(vars.GROVEINDEX_COPY_ENDPOINT ?? ""));
const inR2 = endpoint?.hostname.endsWith(".r2.cloudflarestorage.com");
if (inR2 && store && bucket && store !== bucket) {
  console.error(
    `GROVEINDEX_COPY is in the bucket "${store}", but this deploy makes "${bucket}". In wrangler.jsonc, set GROVEINDEX_COPY to s3://${bucket}/index, or bucket_name to ${store}.`,
  );
  process.exit(1);
}
const embedder = String(vars.GROVEINDEX_EMBEDDER ?? "");
const local = embedder === "" || [embedder, vars.GROVEINDEX_NEXT_EMBEDDER].includes("siglip2");
const image = /^FROM text$/m.test(dockerfile) ? "text" : local ? "full" : "slim";
const chosen = dockerfile.replace(/^FROM (full|slim)$/m, `FROM ${image}`);
if (chosen !== dockerfile) writeFileSync("Dockerfile", chosen);
console.log(`GroveIndex image: ${image}`);
