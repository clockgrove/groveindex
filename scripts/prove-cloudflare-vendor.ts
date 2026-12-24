// Hand-run by the Cloudflare vendor embeddings workflow: one paid request for each kind of input of each
// vendor model on the cloudflare route. Prints the status, the dimension and any error text, with ids and
// tokens removed. Usage: node scripts/prove-cloudflare-vendor.ts [texts in the text request]
import { readFileSync } from "node:fs";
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
// Two of each, since indexing sends several in one request.
const media = (name: string) => {
  const url = new URL(`../test/fixtures/hosted/cloudflare-recorded/${name}`, import.meta.url);
  return [readFileSync(url), readFileSync(url)];
};
for (const { vendor, model, vendorPath, inputs } of CATALOG) {
  if (vendorPath === undefined) continue;
  for (const input of inputs) {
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
    const label = `${vendor}/${model} ${input}`;
    try {
      const vectors =
        input === "image"
          ? await embedder.embedImages!(media("img.png"))
          : input === "audio"
            ? await embedder.embedAudio!(media("tone.wav"))
            : input === "video"
              ? await embedder.embedVideo!(media("clip.mp4"))
              : await embedder.embedTexts(texts);
      console.log(`${label}: ${status}, ${vectors.length} x ${vectors[0]?.length}`);
    } catch (err) {
      process.exitCode = 1;
      const said = failure || (err instanceof Error ? err.message : String(err));
      console.log(`${label}: ${status}, ${clean(said)}`);
    }
  }
}
