// Hand-run by the Cloudflare vendor embeddings workflow: one paid request for each vendor model on the
// cloudflare route. Prints the status, the dimension and any error text, with ids and tokens removed.
// Usage: node scripts/prove-cloudflare-vendor.ts [texts per request]
import { CATALOG } from "../src/hosted/catalog.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";

const hidden = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]
  .map((name) => process.env[name] ?? "")
  .filter((value) => value !== "");
const clean = (text: string) =>
  hidden
    .reduce((t, value) => t.replaceAll(value, "[id]"), text)
    .replace(/\b(?:sk-|org-|proj_|AIza)[\w*-]+|\b[\w-]*\d[\w-]{19,}/g, "[id]")
    .replace(/\s+/g, " ")
    .slice(0, 500);

const texts = ["a red bicycle", "a quarterly budget"].slice(0, Number(process.argv[2] ?? 2));
for (const { vendor, model, vendorPath } of CATALOG) {
  if (vendorPath === undefined) continue;
  let sent = 0;
  let status = "no answer";
  let failure = "";
  const embedder = hostedEmbedder({
    route: "cloudflare",
    vendor,
    model,
    key: { keyEnv: "CLOUDFLARE_API_TOKEN" },
    retention: "provider-terms",
    async fetch(url, init) {
      // The SDK would send a failed request again.
      if (sent++ > 0) throw new Error("one request only");
      const res = await fetch(url, init);
      status = `HTTP ${res.status}`;
      if (!res.ok) failure = await res.clone().text();
      return res;
    },
  });
  try {
    const vectors = await embedder.embedTexts(texts);
    console.log(`${vendor}/${model}: ${status}, ${vectors.length} x ${vectors[0]?.length}`);
  } catch (err) {
    process.exitCode = 1;
    const said = failure || (err instanceof Error ? err.message : String(err));
    console.log(`${vendor}/${model}: ${status}, ${clean(said)}`);
  }
}
