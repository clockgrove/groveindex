import { GroveIndexError } from "../../errors.ts";
import type { RouteClient, RouteContext } from "../route.ts";
import { google, openai } from "./ai-sdk.ts";

const GATEWAY = "https://gateway.ai.cloudflare.com/v1";

/** The gateway's own refusal (`error: [{ code, message }]`); a vendor's error has another shape. */
async function refusal(res: Response): Promise<{ code: number; message: string } | undefined> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { error?: unknown; errors?: unknown } | null;
  const first = [body?.error, body?.errors].find(Array.isArray)?.[0];
  return typeof first?.code === "number"
    ? { code: first.code, message: String(first.message) }
    : undefined;
}

/**
 * A model its vendor serves: the vendor's own request, sent to the gateway's address for that vendor.
 * It carries only the Cloudflare token, so the gateway adds the vendor key stored there or, without one, bills the account's credits.
 */
export function cloudflareVendor(ctx: RouteContext, path: string): RouteClient {
  const { accountId, gatewayId } = ctx.cloudflare!;
  const send: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    // The gateway forwards a vendor credential as it is, so the SDK's must not be there.
    headers.delete("authorization");
    headers.delete("x-goog-api-key");
    headers.set("cf-aig-authorization", `Bearer ${ctx.key}`);
    const res = await ctx.fetch(url, { ...init, headers, redirect: "error" });
    if (res.status === 400 || res.status === 402 || res.status === 403) {
      const refused = await refusal(res);
      if (refused) {
        throw new GroveIndexError(
          "remote_failed",
          `Cloudflare AI Gateway refused the request: ${refused.message}`,
          {
            details: { status: res.status, code: refused.code },
            hint: `store your ${ctx.vendor} key in the gateway's Provider Keys, or load AI Gateway credits`,
          },
        );
      }
    }
    return res;
  };
  const vendor = ctx.vendor === "google" ? google : openai;
  return vendor({ ...ctx, baseUrl: `${GATEWAY}/${accountId}/${gatewayId}/${path}`, fetch: send });
}
