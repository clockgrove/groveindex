/** Ends the Dockerfile with the image this configuration needs. Wrangler runs it on each deploy. */
import { readFileSync, writeFileSync } from "node:fs";
import { unstable_readConfig } from "wrangler";

const { vars } = unstable_readConfig({ config: "wrangler.jsonc" }, { hideWarnings: true });
const embedder = String(vars.GROVEINDEX_EMBEDDER ?? "");
const image = embedder === "" || embedder === "siglip2" ? "full" : "slim";
const dockerfile = readFileSync("Dockerfile", "utf8");
const chosen = dockerfile.replace(/^FROM (full|slim)$/m, `FROM ${image}`);
if (chosen !== dockerfile) writeFileSync("Dockerfile", chosen);
console.log(`GroveIndex image: ${image}`);
