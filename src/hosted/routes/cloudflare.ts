import { GroveIndexError } from "../../errors.ts";
import { imageMime, videoMime, audioFormat } from "../media.ts";
import {
  type HostedInput,
  HttpStatusError,
  RejectedKeyError,
  type RouteFactory,
} from "../route.ts";

function mediaPart(kind: HostedInput, bytes: Uint8Array) {
  const data = Buffer.from(bytes).toString("base64");
  if (kind === "audio") {
    return { type: "input_audio", input_audio: { format: audioFormat(bytes), data } };
  }
  if (kind === "video") {
    return { type: "video_url", video_url: { url: `data:${videoMime(bytes)};base64,${data}` } };
  }
  return { type: "image_url", image_url: { url: `data:${imageMime(bytes)};base64,${data}` } };
}

export const cloudflare: RouteFactory = (ctx) => {
  if (!ctx.cloudflare) throw new GroveIndexError("invalid_input", "missing Cloudflare gateway");
  const { accountId, gatewayId } = ctx.cloudflare;
  const url = `${ctx.baseURL}/accounts/${accountId}/ai/run/@cf/${ctx.vendor}/${ctx.model}`;
  const headers = new Headers({
    Authorization: `Bearer ${ctx.key}`,
    "Content-Type": "application/json",
    "cf-aig-gateway-id": gatewayId,
  });
  if (ctx.retention === "zero") {
    headers.set("cf-aig-collect-log", "false");
    headers.set("cf-aig-skip-cache", "true");
  }

  return {
    async embed(kind, items) {
      const gemma = ctx.model === "embeddinggemma-2";
      const item = items[0]!;
      const body = !gemma
        ? { text: items }
        : typeof item === "string"
          ? { input: items, dimensions: ctx.dimension }
          : {
              messages: [{ role: "user", content: [mediaPart(kind, item)] }],
              dimensions: ctx.dimension,
            };
      const res = await ctx.fetch(url, {
        method: "POST",
        headers,
        redirect: "error",
        body: JSON.stringify(body),
      });
      const reply = await res.json().catch(() => null);
      if (!res.ok || reply?.success === false) {
        const code = reply?.errors?.[0]?.code;
        if (code === 10000 || code === 6003 || code === 9109) {
          throw new RejectedKeyError(res.status, res.headers);
        }
        if (
          code === 5007 ||
          code === 3042 ||
          res.status === 413 ||
          /too long|exceeds.*(token|length)|no such model|model .*not found/i.test(
            reply?.errors?.[0]?.message ?? "",
          )
        ) {
          throw new GroveIndexError(
            "invalid_input",
            "Cloudflare rejected the model or input length",
            { details: { status: res.status, code } },
          );
        }
        throw new HttpStatusError(res.status, res.headers);
      }
      const rows = reply?.result?.data;
      const vector = gemma ? rows?.[0]?.embedding : rows?.[0];
      if (
        !Array.isArray(rows) ||
        rows.length !== 1 ||
        !Array.isArray(vector) ||
        !vector.every(Number.isFinite)
      ) {
        throw new GroveIndexError("remote_failed", "invalid Workers AI embedding response");
      }
      const promptTokens = reply.result.usage?.prompt_tokens;
      return {
        vectors: [vector],
        ...(Number.isSafeInteger(promptTokens) && promptTokens >= 0 && { usage: { promptTokens } }),
      };
    },
  };
};
