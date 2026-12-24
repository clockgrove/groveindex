/**
 * Prepares the bench's Cloudflare account: creates its bucket if missing and writes the settings the
 * later steps read to `$GITHUB_ENV`. R2 takes an API token as S3 credentials: the token's id is the
 * access key, and the SHA-256 of its value is the secret key. When `IMAGES` names the slim image, it
 * also embeds one word through the AI Gateway, so a token or gateway that cannot do that stops the
 * run here. Cloudflare can refuse a word for want of credits (2021) while the gateway bills Workers AI
 * the standard way, so that answer is asked for again a few times and each one is logged.
 */
import { createHash } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { HOSTED } from "./build.ts";

const API = "https://api.cloudflare.com/client/v4";
export const BUCKET = "groveindex-bench-west";
/** Where the callers run, so that no search crosses a continent. */
const LOCATION = "wnam";
const EMBED_TRIES = 5;
const NEEDED = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_GATEWAY_ID"] as const;

export async function prepare(
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  waitMs = 60_000,
): Promise<Record<string, string>> {
  const missing = NEEDED.filter((name) => !env[name]);
  if (missing.length > 0) {
    throw new Error(`Set the secrets ${missing.map((name) => `BENCH_${name}`).join(", ")}`);
  }
  const token = env.CLOUDFLARE_API_TOKEN as string;
  const account = `/accounts/${env.CLOUDFLARE_ACCOUNT_ID}`;
  const call = async (path: string, body?: unknown, headers?: Record<string, string>) => {
    const response = await fetcher(API + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const { result, errors } = (await response.json().catch(() => ({}))) as {
      result?: { id?: string };
      errors?: { code?: number; message?: string }[];
    };
    const why = (errors ?? []).map((e) => ` (${e.code}: ${e.message})`).join("");
    return {
      status: response.status,
      id: response.ok ? result?.id : undefined,
      failure: `${response.status}${why}`,
      noCredits: (errors ?? []).some((e) => e.code === 2021),
      ray: response.headers.get("cf-ray"),
    };
  };

  // A token belongs to an account or to a user, and only its own endpoint knows it.
  const id = (await call(`${account}/tokens/verify`)).id ?? (await call("/user/tokens/verify")).id;
  if (id === undefined) {
    throw new Error("Cloudflare does not accept BENCH_CLOUDFLARE_API_TOKEN for this account");
  }

  const found = await call(`${account}/r2/buckets/${BUCKET}`);
  if (found.status === 404) {
    const made = await call(`${account}/r2/buckets`, {
      name: BUCKET,
      locationHint: LOCATION,
    });
    if (made.status !== 200) throw new Error(`Creating the bucket failed with ${made.failure}`);
  } else if (found.status !== 200) {
    throw new Error(`Reading the bucket failed with ${found.failure}: the token needs R2 edit`);
  }

  if (env.IMAGES === undefined || env.IMAGES.split(" ").includes("slim")) {
    const model = `@cf/${HOSTED.vendor}/${HOSTED.model}`;
    const gateway = { "cf-aig-gateway-id": env.CLOUDFLARE_GATEWAY_ID as string };
    const embed = () => call(`${account}/ai/run/${model}`, { text: ["lantern"] }, gateway);
    console.log(`The gateway is named default: ${env.CLOUDFLARE_GATEWAY_ID === "default"}`);
    let embedded = await embed();
    for (let tried = 1; embedded.noCredits && tried <= EMBED_TRIES; tried++) {
      console.log(`${new Date().toISOString()} ${embedded.failure} cf-ray ${embedded.ray}`);
      if (tried === EMBED_TRIES) break;
      await sleep(waitMs);
      embedded = await embed();
      if (embedded.status === 200)
        console.log(`${new Date().toISOString()} 200 cf-ray ${embedded.ray}`);
    }
    if (embedded.status !== 200) {
      throw new Error(
        `The check ${env.BENCH_NAME ?? "of the slim image"} did not run. Embedding through the AI Gateway failed with ${embedded.failure}: the token needs AI Gateway run, and the gateway must exist and have credits`,
      );
    }
  }

  return {
    BENCH_REMOTE_BUCKET: BUCKET,
    BENCH_REMOTE_ENDPOINT: `https://${env.CLOUDFLARE_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    BENCH_REMOTE_REGION: "auto",
    AWS_ACCESS_KEY_ID: id,
    AWS_SECRET_ACCESS_KEY: createHash("sha256").update(token).digest("hex"),
  };
}

if (import.meta.main) {
  const settings = await prepare(process.env);
  for (const name of ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"]) {
    console.log(`::add-mask::${settings[name]}`);
  }
  const lines = Object.entries(settings).map(([name, value]) => `${name}=${value}\n`);
  await appendFile(process.env.GITHUB_ENV as string, lines.join(""));
  console.log(`The bench keeps its collections in the bucket ${BUCKET}`);
}
