/** Cloudflare's API for one account, and what R2 takes as S3 credentials there. */
import { createHash } from "node:crypto";

const API = "https://api.cloudflare.com/client/v4";

export function cloudflare(
  { token, account }: { token: string; account: string },
  fetcher: typeof fetch = fetch,
) {
  const call = async (
    path: string,
    body?: unknown,
    { headers, method }: { headers?: Record<string, string>; method?: string } = {},
  ) => {
    const response = await fetcher(API + path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const { result, errors } = (await response.json().catch(() => ({}))) as {
      result?: { id?: string; location?: string };
      errors?: { code?: number; message?: string }[];
    };
    const why = (errors ?? []).map((e) => ` (${e.code}: ${e.message})`).join("");
    return {
      status: response.status,
      id: response.ok ? result?.id : undefined,
      location: result?.location,
      failure: `${response.status}${why}`,
      noCredits: (errors ?? []).some((e) => e.code === 2021),
      ray: response.headers.get("cf-ray"),
    };
  };
  const at = `/accounts/${account}`;
  return {
    call,
    /** The account's part of a path. */
    at,
    /** R2 takes an API token as S3 credentials: the token's id, and the SHA-256 of its value. */
    async keys() {
      // A token belongs to an account or to a user, and only its own endpoint knows it.
      const id = (await call(`${at}/tokens/verify`)).id ?? (await call("/user/tokens/verify")).id;
      if (id === undefined) {
        throw new Error("Cloudflare does not accept BENCH_CLOUDFLARE_API_TOKEN for this account");
      }
      return {
        AWS_ACCESS_KEY_ID: id,
        AWS_SECRET_ACCESS_KEY: createHash("sha256").update(token).digest("hex"),
      };
    },
    /** The account's S3 endpoint. */
    endpoint: `https://${account}.r2.cloudflarestorage.com`,
    /** Creates the bucket if it is missing. */
    async bucket(name: string, locationHint: string) {
      const found = await call(`${at}/r2/buckets/${name}`);
      if (found.status === 404) {
        const made = await call(`${at}/r2/buckets`, { name, locationHint });
        // Another run may have made it since.
        if (made.status !== 200 && made.status !== 409)
          throw new Error(`Creating the bucket failed with ${made.failure}`);
      } else if (found.status !== 200) {
        throw new Error(`Reading the bucket failed with ${found.failure}: the token needs R2 edit`);
      }
    },
  };
}
