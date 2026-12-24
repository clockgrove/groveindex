import { readOptions } from "../../deadline.ts";
import { GroveIndexError } from "../../errors.ts";
import { operation } from "../../telemetry.ts";
import { audioFormat, base64, dataUri, imageMime, videoMime } from "../media.ts";
import {
  type HostedInput,
  HttpStatusError,
  RejectedKeyError,
  type RouteFactory,
} from "../route.ts";
import { catalogModel, isBge } from "../catalog.ts";
import { cloudflareVendor } from "./cloudflare-vendor.ts";
import { MAX_RETRIES, realSleep, waitMs } from "./retry.ts";

/** A failure of the service is mostly over at once, and a search waits for it. */
const FAILURE_WAIT_MS = 200;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mediaPart(kind: HostedInput, bytes: Uint8Array) {
  if (kind === "audio") {
    return {
      type: "input_audio",
      input_audio: { format: audioFormat(bytes), data: base64(bytes) },
    };
  }
  if (kind === "video") {
    return { type: "video_url", video_url: { url: dataUri(videoMime(bytes), bytes) } };
  }
  return { type: "image_url", image_url: { url: dataUri(imageMime(bytes), bytes) } };
}

export const cloudflare: RouteFactory = (ctx) => {
  if (!ctx.cloudflare) throw new GroveIndexError("invalid_input", "missing Cloudflare gateway");
  const vendorPath = catalogModel("cloudflare", ctx.vendor, ctx.model)?.vendorPath;
  if (vendorPath !== undefined) return cloudflareVendor(ctx, vendorPath);
  const { accountId, gatewayId } = ctx.cloudflare;
  const url = `${ctx.baseUrl}/accounts/${accountId}/ai/run/@cf/${ctx.vendor}/${ctx.model}`;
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
        ? { text: items, ...(isBge(ctx.model) && { pooling: "cls" }) }
        : typeof item === "string"
          ? { input: items, dimensions: ctx.dimension }
          : {
              messages: [{ role: "user", content: [mediaPart(kind, item)] }],
              dimensions: ctx.dimension,
            };
      const serialized = JSON.stringify(body);
      const send = () =>
        ctx.fetch(url, { method: "POST", headers, redirect: "error", body: serialized });
      let res = await send();
      for (let tries = 0; tries < MAX_RETRIES; tries++) {
        const limited = res.status === 429;
        if (!limited && res.status < 500) break;
        const wait = limited ? waitMs(res.headers) : waitMs(res.headers, FAILURE_WAIT_MS);
        // A caller that would have given up by then gets the service's answer now.
        if (wait >= (readOptions().deadlineMs ?? Infinity)) break;
        await res.body?.cancel();
        await realSleep(wait);
        res = await send();
        const op = operation();
        if (op) op.retries++;
      }
      const bodyJson: unknown = await res.json().catch(() => null);
      const reply = record(bodyJson) ? bodyJson : {};
      if (!res.ok || reply.success === false) {
        const error = Array.isArray(reply.errors) && record(reply.errors[0]) ? reply.errors[0] : {};
        const code = typeof error.code === "number" ? error.code : undefined;
        if (code === 10000 || code === 6003 || code === 9109) {
          throw new RejectedKeyError(res.status, res.headers);
        }
        if (code === 8007) {
          throw new GroveIndexError("invalid_input", "Cloudflare input too long", {
            details: { status: res.status, code },
          });
        }
        if (
          code === 3030 ||
          code === 7000 ||
          code === 5007 ||
          code === 3042 ||
          /too long|exceeds.*(token|length)|no such model|model .*not found/i.test(
            typeof error.message === "string" ? error.message : "",
          )
        ) {
          throw new GroveIndexError("invalid_input", "Cloudflare rejected the model or input", {
            details: { status: res.status, code },
          });
        }
        throw new HttpStatusError(res.status, res.headers);
      }
      const result = record(reply.result) ? reply.result : {};
      const rows = result.data;
      const vectors: unknown[] = (Array.isArray(rows) ? rows : []).map((row: unknown) =>
        gemma ? (record(row) ? row.embedding : undefined) : row,
      );
      if (
        vectors.length !== items.length ||
        !vectors.every((v): v is number[] => Array.isArray(v) && v.every(Number.isFinite))
      ) {
        throw new GroveIndexError("remote_failed", "invalid Workers AI embedding response");
      }
      if (vectors.length === 1 && vectors[0]!.length === ctx.dimension)
        ctx.recordCloudflare?.(serialized, vectors[0]!);
      const promptTokens = record(result.usage) ? result.usage.prompt_tokens : undefined;
      return {
        vectors,
        ...(typeof promptTokens === "number" &&
          Number.isSafeInteger(promptTokens) &&
          promptTokens >= 0 && { usage: { promptTokens } }),
      };
    },
  };
};
