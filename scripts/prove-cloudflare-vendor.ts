// Hand-run by the Cloudflare vendor requests workflow: one paid request for each kind of input of each
// vendor embedding model on the cloudflare route, and for each of its rerankers. Prints the status, the
// dimension or scores and any error text, with ids and tokens removed.
// Usage: node scripts/prove-cloudflare-vendor.ts [texts in the text request] [embedders|rerankers|all]
import { readFileSync } from "node:fs";
import { CATALOG } from "../src/hosted/catalog.ts";
import { cloudflareTokenCounter } from "../src/hosted/cloudflare-tokens.ts";
import { hostedEmbedder } from "../src/hosted/embedder.ts";
import {
  HOSTED_RERANKERS,
  type HostedRerankerName,
  hostedReranker,
} from "../src/hosted/reranker.ts";

const hidden = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"]
  .map((name) => process.env[name] ?? "")
  .filter((value) => value !== "");
const clean = (text: string) =>
  hidden
    .reduce((t, value) => t.replaceAll(value, "[id]"), text)
    .replace(/\b(?:sk-|org-|proj_|AIza)[\w*-]+|\b[\w-]*\d[\w-]{19,}/g, "[id]")
    .replace(/\s+/g, " ")
    .slice(0, 500);

const only = process.argv[3] ?? "all";
const texts = ["a red bicycle", "a quarterly budget"].slice(0, Number(process.argv[2] ?? 2));
// Two of each, since indexing sends several in one request.
const media = (name: string) => {
  const url = new URL(`../test/fixtures/hosted/cloudflare-recorded/${name}`, import.meta.url);
  return [readFileSync(url), readFileSync(url)];
};
for (const { vendor, model, vendorPath, inputs } of CATALOG) {
  if (vendorPath === undefined || only === "rerankers") continue;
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

// As many passages as a search sends, longer together than Jev takes; the last one answers.
const prose = readFileSync(new URL("../docs/hosted.md", import.meta.url), "utf8").repeat(4);
const passages = Array.from({ length: 79 }, (_, i) => prose.slice(i * 2000, (i + 1) * 2000));
passages.push("The lease of the red bicycle ends on 4 May.");
for (const [name, info] of Object.entries(HOSTED_RERANKERS)) {
  if (!name.startsWith("cloudflare/") || only === "embedders") continue;
  let sent = 0;
  let status = "no answer";
  let seen = "";
  let counted = 0;
  let reported: number | undefined;
  const score = hostedReranker(name as HostedRerankerName, {
    retention: info.zeroRetention ? "zero" : "provider-terms",
    timeoutMs: 60_000,
    onUsage: ({ promptTokens }) => {
      reported = promptTokens;
    },
    async fetch(url, init) {
      if (sent++ > 0) throw new Error("one request only");
      counted = cloudflareTokenCounter("qwen3-embedding-0.6b")(String(init?.body));
      const res = await fetch(url, init);
      status = `HTTP ${res.status}`;
      const costs = [...res.headers].filter(([header]) => /cost|neuron|usage/i.test(header));
      seen = `${JSON.stringify(costs)} ${(await res.clone().text()).slice(-300)}`;
      return res;
    },
  });
  try {
    const scores = await score("When does the lease of the red bicycle end?", passages);
    const best = scores.indexOf(Math.max(...scores));
    const count = `${counted} tokens counted, ${reported ?? "none"} reported`;
    console.log(`${name}: ${status}, ${scores.length} scores, best ${best}, ${count}`);
    if (best !== passages.length - 1) process.exitCode = 1;
  } catch (err) {
    process.exitCode = 1;
    console.log(`${name}: ${status}, ${clean(err instanceof Error ? err.message : String(err))}`);
  }
  console.log(`  ${clean(seen)}`);
}
