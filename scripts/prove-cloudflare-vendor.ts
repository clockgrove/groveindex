// Hand-run by the Cloudflare vendor requests workflow: one paid request for each kind of input of each
// vendor embedding model on the cloudflare route, and one search's worth for each of its rerankers. Prints
// the status, the dimension or scores and any error text, with ids and tokens removed.
// Usage: node scripts/prove-cloudflare-vendor.ts [texts in the text request] [embedders|rerankers|all]
import { readFileSync } from "node:fs";
import { CATALOG } from "../src/hosted/catalog.ts";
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

// As many passages as a search sends, in several languages; the last one answers.
const languages = [
  "The library is closed on Mondays, and opens at nine from Tuesday to Friday.",
  "図書館は毎週月曜日に休館し、火曜日から金曜日までは午前九時に開きます。",
  "تفتح المكتبة أبوابها كل يوم من الساعة التاسعة صباحا حتى الخامسة مساء.",
  "पुस्तकालय सोमवार को बंद रहता है और मंगलवार से सुबह नौ बजे खुलता है।",
];
const passages = Array.from({ length: 79 }, (_, i) => languages[i % 4]!.repeat(20));
passages.push("The lease of the red bicycle ends on 4 May.");
for (const [name, info] of Object.entries(HOSTED_RERANKERS)) {
  if (!name.startsWith("cloudflare/") || only === "embedders") continue;
  const statuses: number[] = [];
  let tokens = 0;
  const score = hostedReranker(name as HostedRerankerName, {
    retention: info.zeroRetention ? "zero" : "provider-terms",
    timeoutMs: 60_000,
    onUsage: ({ promptTokens = 0 }) => {
      tokens += promptTokens;
    },
    async fetch(url, init) {
      const res = await fetch(url, init);
      statuses.push(res.status);
      return res;
    },
  });
  try {
    const started = performance.now();
    const scores = await score("When does the lease of the red bicycle end?", passages);
    const ms = Math.round(performance.now() - started);
    const first = scores.indexOf(Math.max(...scores)) === passages.length - 1;
    if (!first) process.exitCode = 1;
    const top = scores.toSorted((a, b) => b - a).slice(0, 2);
    console.log(
      `${name}: HTTP ${statuses.join()}, ${tokens} tokens, ${ms} ms, the answer ${first ? "" : "not "}first (${top.join(", ")})`,
    );
  } catch (err) {
    process.exitCode = 1;
    const said = err instanceof Error ? err.message : String(err);
    console.log(`${name}: HTTP ${statuses.join()}, ${clean(said)}`);
  }
}
