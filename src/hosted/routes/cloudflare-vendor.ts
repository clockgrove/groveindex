import { GroveIndexError } from "../../errors.ts";
import type { RouteClient, RouteContext } from "../route.ts";
import { google, openai } from "./ai-sdk.ts";

const GATEWAY = "https://gateway.ai.cloudflare.com/v1";

/** The gateway's codes for a request with no vendor key: https://developers.cloudflare.com/ai-gateway/reference/troubleshooting/ */
const NO_KEY = new Set([2044, 2049]);

/** The gateway's own refusal (`error: [{ code, message }]`); a vendor's error has another shape. */
async function refusal(res: Response): Promise<{ code: number; message: string } | undefined> {
  const body = (await res
    .clone()
    .json()
    .catch(() => null)) as { error?: { code?: unknown; message?: unknown }[] } | null;
  const first = body?.error?.[0];
  return typeof first?.code === "number"
    ? { code: first.code, message: String(first.message) }
    : undefined;
}

/**
 * A model its vendor serves: the vendor's own request, sent to the gateway's address for that vendor.
 * It carries only the Cloudflare token, so the gateway adds the vendor key stored there, or pays with its
 * own credits for a model they cover.
 */
export function cloudflareVendor(ctx: RouteContext, path: string): RouteClient {
  const { accountId, gatewayId } = ctx.cloudflare!;
  const send: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    // The gateway forwards a vendor key as it is, so the one the SDK sets must not be there.
    headers.delete("x-goog-api-key");
    headers.delete("authorization");
    headers.set("cf-aig-authorization", `Bearer ${ctx.key}`);
    const res = await ctx.fetch(url, { ...init, headers, redirect: "error" });
    // A rejected key and a rate limit have errors of their own.
    if (res.ok || res.status === 401 || res.status === 429) return res;
    const refused = await refusal(res);
    if (!refused) return res;
    const { code } = refused;
    const message = `Cloudflare AI Gateway refused the request: ${refused.message}`;
    // The SDK sends a failed request again, and reads the message from its vendor's shape.
    if (res.status >= 500) {
      return Response.json(
        { error: { code, message, status: "" } },
        { status: res.status, headers: res.headers },
      );
    }
    throw new GroveIndexError("remote_failed", message, {
      details: { status: res.status, code },
      ...(NO_KEY.has(code) && {
        hint: `store your ${ctx.vendor} key in the gateway's Provider Keys`,
      }),
    });
  };
  const vendor = ctx.vendor === "openai" ? openai : google;
  return vendor({ ...ctx, baseUrl: `${GATEWAY}/${accountId}/${gatewayId}/${path}`, fetch: send });
}
