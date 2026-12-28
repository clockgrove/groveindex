import type { GatewayEmbeddingModelId } from "@ai-sdk/gateway";
import type * as Ai from "ai";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { catalogModel, resizable, VOYAGE_MULTIMODAL_DIMENSION } from "../catalog.ts";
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
  unsupportedDimension,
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
        let response: Response | undefined;
        const b = await build({
          ...ctx,
          async fetch(input, init) {
            response = undefined;
            response = await ctx.fetch(input, init);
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
            try {
              return await embedMany({
                model: b.model,
                values: call.values,
                maxRetries: 0,
                ...(call.providerOptions ? { providerOptions: call.providerOptions } : {}),
              });
            } catch (err) {
              if (response?.status === 429 && statusFrom(err) === 429) {
                throw new HttpStatusError(429, response.headers);
              }
              throw err;
            }
          },
          (error, attempt) =>
            error instanceof Error && "isRetryable" in error && error.isRetryable === true
              ? waitMs(response?.headers, 2000 * 2 ** attempt)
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

// The SDK also accepts arbitrary strings. Only literal model IDs require a mapping.
type VendorOf<Id> = Id extends `${infer Vendor}/${string}` ? Vendor : never;

const dimensions = (dimensions: number) => ({ dimensions });
const outputDimension = (outputDimension: number) => ({ outputDimension });
const sizeOptions = {
  alibaba: null,
  amazon: null,
  cohere: outputDimension,
  google: (outputDimensionality: number) => ({ outputDimensionality }),
  mistral: outputDimension,
  openai: dimensions,
  perplexity: dimensions,
  voyage: outputDimension,
} satisfies Record<
  VendorOf<GatewayEmbeddingModelId>,
  null | ((size: number) => Record<string, number>)
>;

function gatewaySize(ctx: RouteContext): NonNullable<ProviderOptions> {
  const { vendor, model, dimension } = ctx;
  if (!resizable(catalogModel("gateway", vendor, model))) return {};
  const id = `${vendor}/${model}`;
  // @ai-sdk/gateway 4.0.181 lists options by host. The gateway can choose either host for 8B.
  switch (id) {
    case "amazon/titan-embed-text-v2":
      return { bedrock: dimensions(dimension) };
    case "alibaba/qwen3-embedding-0.6b":
    case "alibaba/qwen3-embedding-4b":
      return { deepinfra: dimensions(dimension) };
    case "alibaba/qwen3-embedding-8b":
      return { deepinfra: dimensions(dimension), nebius: dimensions(dimension) };
    case "mistral/mistral-embed":
    case "openai/text-embedding-ada-002":
      break;
    default: {
      const option = Object.hasOwn(sizeOptions, vendor)
        ? sizeOptions[vendor as keyof typeof sizeOptions]
        : undefined;
      if (option) return { [vendor]: option(dimension) };
    }
  }
  throw unsupportedDimension("gateway", ctx);
}

export const gateway = sdkRoute("gateway", async (ctx) => {
  const size = gatewaySize(ctx);
  const { createGateway } = await loadPeer<typeof import("@ai-sdk/gateway")>("@ai-sdk/gateway");
  const provider = createGateway({ apiKey: ctx.key, baseURL: ctx.baseUrl, fetch: ctx.fetch });
  return {
    model: textModel(provider, `${ctx.vendor}/${ctx.model}`),
    // No host is pinned: the Gateway picks any host serving the model, with zero data retention unless retention is "provider-terms".
    // It ignores the call's own `dimensions`, so the size goes in the host's provider options.
    providerOptions: {
      gateway: {
        ...(ctx.retention === "zero" ? { zeroDataRetention: true } : {}),
        disallowPromptTraining: true,
      },
      ...size,
    },
    cost: gatewayCost,
  };
});

export const openai = sdkRoute("openai", async (ctx) => {
  const { createOpenAI } = await loadPeer<typeof import("@ai-sdk/openai")>("@ai-sdk/openai");
  const provider = createOpenAI({ apiKey: ctx.key, baseURL: ctx.baseUrl, fetch: ctx.fetch });
  return {
    model: textModel(provider, ctx.model),
    providerOptions: { openai: sizeOptions.openai(ctx.dimension) },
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
          ...sizeOptions.google(ctx.dimension),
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
    ...(resizable(catalogModel("cohere", ctx.vendor, ctx.model))
      ? sizeOptions.cohere(ctx.dimension)
      : {}),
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
    // The multimodal endpoint has no outputDimension option.
    if (ctx.dimension !== VOYAGE_MULTIMODAL_DIMENSION) throw unsupportedDimension("voyage", ctx);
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
        ...(resizable(info) ? sizeOptions.voyage(ctx.dimension) : {}),
      },
    },
  };
});
