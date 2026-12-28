import type * as Ai from "ai";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import { audioMime, base64, dataUri, imageMime, videoMime } from "../media.ts";
import { loadPeer } from "../peer.ts";
import {
  HttpStatusError,
  type RouteClient,
  type RouteContext,
  type RouteCost,
  type RouteFactory,
  type RouteName,
  statusFrom,
} from "../route.ts";
import { retryLimited, waitMs } from "./retry.ts";

type EmbeddingModel = Parameters<typeof Ai.embedMany>[0]["model"];
type ProviderOptions = Parameters<typeof Ai.embedMany>[0]["providerOptions"];
type EmbedResult = Awaited<ReturnType<typeof Ai.embedMany>>;
type Item = string | Uint8Array;

interface Call {
  values: string[];
  providerOptions?: ProviderOptions;
}

interface Built {
  model: EmbeddingModel;
  /** The call's values and provider options for one batch of one kind. */
  call?: (kind: EmbedderInput, items: Item[]) => Call;
  providerOptions?: ProviderOptions;
  /** What the response says the call cost, if it says. */
  cost?: (result: EmbedResult) => RouteCost | undefined;
}

/** Wraps a lazily built SDK model in the route contract. */
function sdkRoute(route: RouteName, build: (ctx: RouteContext) => Promise<Built>): RouteFactory {
  return (ctx) => {
    const takes = ctx.inputs ?? catalogModel(route, ctx.vendor, ctx.model)?.inputs ?? ["text"];
    const client: RouteClient = {
      async embed(kind: EmbedderInput, items) {
        if (!takes.includes(kind)) {
          throw new GroveIndexError(
            "invalid_input",
            `${ctx.model} on the ${route} route does not embed ${kind}`,
          );
        }
        // Gateway can drop response headers. Keep them local to this embed, even for concurrent calls.
        const last: { response?: Response } = {};
        const b = await build({
          ...ctx,
          async fetch(input, init) {
            const response = await ctx.fetch(input, init);
            last.response = response;
            return response;
          },
        });
        const call: Call = b.call?.(kind, items) ?? {
          values: items as string[],
          ...(b.providerOptions ? { providerOptions: b.providerOptions } : {}),
        };
        const { embedMany } = await loadPeer<typeof Ai>("ai");
        // The SDK discards waits of a minute or more. Use one retry budget for all failures.
        const result = await retryLimited(
          async () => {
            delete last.response;
            try {
              return await embedMany({
                model: b.model,
                values: call.values,
                maxRetries: 0,
                ...(call.providerOptions ? { providerOptions: call.providerOptions } : {}),
              });
            } catch (err) {
              if (last.response?.status === 429 && statusFrom(err) === 429) {
                throw new HttpStatusError(429, last.response.headers);
              }
              throw err;
            }
          },
          (error, attempt) =>
            error instanceof Error && "isRetryable" in error && error.isRetryable === true
              ? waitMs(last.response?.headers, 2000 * 2 ** attempt)
              : undefined,
        );
        const cost = b.cost?.(result);
        if (cost) ctx.record?.(cost);
        return result.embeddings;
      },
    };
    return client;
  };
}

function textModel(provider: unknown, id: string): EmbeddingModel {
  const p = provider as Record<string, (id: string, settings?: unknown) => EmbeddingModel>;
  const make = p.embeddingModel ?? p.textEmbeddingModel;
  if (!make) throw new GroveIndexError("invalid_input", "this SDK provider has no embedding model");
  return make.call(provider, id);
}

const resizable = (route: RouteName, ctx: RouteContext) =>
  (catalogModel(route, ctx.vendor, ctx.model)?.allowedDims.length ?? 0) > 1;

/** A finite number, or a non-empty numeric string; anything else (null, "", []) is no cost. */
function usd(value: unknown): number | undefined {
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(n) ? n : undefined;
}

function gatewayCost(result: EmbedResult): RouteCost | undefined {
  const cost = usd((result.providerMetadata?.gateway as { cost?: unknown } | undefined)?.cost);
  return cost === undefined ? undefined : { usd: cost };
}

const BILLED = { input_tokens: "inputTokens", image_tokens: "imageTokens" } as const;

function cohereCost(result: EmbedResult): RouteCost | undefined {
  const units: Record<string, number> = {};
  for (const r of result.responses ?? []) {
    const billed = (r?.body as { meta?: { billed_units?: Record<string, unknown> } } | undefined)
      ?.meta?.billed_units;
    for (const [wire, key] of Object.entries(BILLED)) {
      const n = billed?.[wire];
      if (typeof n === "number" && Number.isFinite(n)) units[key] = (units[key] ?? 0) + n;
    }
  }
  return Object.keys(units).length > 0 ? { billedUnits: units } : undefined;
}

/** The provider option each vendor's model takes its size in; the Gateway hands it to whichever host it picks. */
const GATEWAY_DIMENSION: Record<string, string> = {
  openai: "dimensions",
  google: "outputDimensionality",
  cohere: "outputDimension",
};

export const gateway = sdkRoute("gateway", async (ctx) => {
  const { createGateway } = await loadPeer<typeof import("@ai-sdk/gateway")>("@ai-sdk/gateway");
  const provider = createGateway({ apiKey: ctx.key, baseURL: ctx.baseUrl, fetch: ctx.fetch });
  const size = GATEWAY_DIMENSION[ctx.vendor];
  return {
    model: textModel(provider, `${ctx.vendor}/${ctx.model}`),
    // No host is pinned: the Gateway picks any host serving the model, with zero data retention unless retention is "provider-terms".
    // It ignores the call's own `dimensions`, so the size goes in the vendor's provider options.
    providerOptions: {
      gateway: {
        ...(ctx.retention === "zero" ? { zeroDataRetention: true } : {}),
        disallowPromptTraining: true,
      },
      ...(size && resizable("gateway", ctx) ? { [ctx.vendor]: { [size]: ctx.dimension } } : {}),
    },
    cost: gatewayCost,
  };
});

export const openai = sdkRoute("openai", async (ctx) => {
  const { createOpenAI } = await loadPeer<typeof import("@ai-sdk/openai")>("@ai-sdk/openai");
  const provider = createOpenAI({ apiKey: ctx.key, baseURL: ctx.baseUrl, fetch: ctx.fetch });
  return {
    model: textModel(provider, ctx.model),
    providerOptions: { openai: { dimensions: ctx.dimension } },
  };
});

export const google = sdkRoute("google", async (ctx) => {
  const { createGoogleGenerativeAI } =
    await loadPeer<typeof import("@ai-sdk/google")>("@ai-sdk/google");
  const provider = createGoogleGenerativeAI({
    apiKey: ctx.key,
    baseURL: ctx.baseUrl,
    fetch: ctx.fetch,
  });
  const part = (kind: EmbedderInput, b: Uint8Array) => ({
    inlineData: {
      mimeType: kind === "image" ? imageMime(b) : kind === "audio" ? audioMime(b) : videoMime(b),
      data: base64(b),
    },
  });
  return {
    model: textModel(provider, ctx.model),
    call: (kind, items) => ({
      values: kind === "text" ? (items as string[]) : items.map(() => ""),
      providerOptions: {
        google: {
          outputDimensionality: ctx.dimension,
          ...(kind === "text" ? {} : { content: items.map((b) => [part(kind, b as Uint8Array)]) }),
        },
      },
    }),
  };
});

export const cohere = sdkRoute("cohere", async (ctx) => {
  const { createCohere } = await loadPeer<typeof import("@ai-sdk/cohere")>("@ai-sdk/cohere");
  // The SDK posts to `${baseUrl}/embed`; the catalog's host is the API root, whose v2 API it wants.
  const root = ctx.baseUrl.replace(/\/+$/, "");
  const provider = createCohere({
    apiKey: ctx.key,
    baseURL: /\/v\d+$/.test(root) ? root : `${root}/v2`,
    fetch: ctx.fetch,
  });
  const options = {
    inputType: "search_document",
    ...(resizable("cohere", ctx) ? { outputDimension: ctx.dimension } : {}),
  };
  return {
    model: textModel(provider, ctx.model),
    call: (kind, items) =>
      kind === "text"
        ? { values: items as string[], providerOptions: { cohere: options } }
        : {
            values: items.map(() => ""),
            providerOptions: {
              cohere: {
                ...options,
                content: items.map((b) => [
                  {
                    type: "image_url",
                    image_url: { url: dataUri(imageMime(b as Uint8Array), b as Uint8Array) },
                  },
                ]),
              },
            },
          },
    cost: cohereCost,
  };
});

export const voyage = sdkRoute("voyage", async (ctx) => {
  const { createVoyage } =
    await loadPeer<typeof import("voyage-ai-provider")>("voyage-ai-provider");
  const provider = createVoyage({ apiKey: ctx.key, baseURL: ctx.baseUrl, fetch: ctx.fetch });
  const info = catalogModel("voyage", ctx.vendor, ctx.model);
  if ((ctx.inputs ?? info?.inputs ?? []).includes("image")) {
    return {
      model: provider.multimodalEmbeddingModel(ctx.model) as unknown as EmbeddingModel,
      call: (kind, items) =>
        kind === "text"
          ? { values: items as string[], providerOptions: { voyage: { inputType: "document" } } }
          : {
              values: items.map(() => ""),
              providerOptions: {
                voyage: {
                  inputType: "document",
                  content: items.map((b) => [
                    {
                      type: "image_base64",
                      image_base64: dataUri(imageMime(b as Uint8Array), b as Uint8Array),
                    },
                  ]),
                },
              },
            },
    };
  }
  return {
    model: provider.embeddingModel(ctx.model) as unknown as EmbeddingModel,
    providerOptions: {
      voyage: {
        inputType: "document",
        ...(resizable("voyage", ctx) ? { outputDimension: ctx.dimension } : {}),
      },
    },
  };
});
