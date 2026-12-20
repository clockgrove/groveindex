import type * as Ai from "ai";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import { audioMime, imageMime, videoMime } from "../media.ts";
import { loadPeer } from "../peer.ts";
import {
  HttpStatusError,
  type RouteClient,
  type RouteContext,
  type RouteCost,
  type RouteFactory,
  type RouteName,
  rateLimitedFrom,
} from "../route.ts";

type EmbeddingModel = Parameters<typeof Ai.embedMany>[0]["model"];
type ProviderOptions = Parameters<typeof Ai.embedMany>[0]["providerOptions"];
type EmbedResult = Awaited<ReturnType<typeof Ai.embedMany>>;
type Item = string | Uint8Array;

interface Call {
  values: string[];
  providerOptions?: ProviderOptions;
  dimensions?: number;
}

interface Built {
  model: EmbeddingModel;
  /** The call's values, provider options and requested dimensions for one batch of one kind. */
  call?: (kind: EmbedderInput, items: Item[]) => Call;
  providerOptions?: ProviderOptions;
  dimensions?: number;
  /** What the response says the call cost, if it says. */
  cost?: (result: EmbedResult) => RouteCost | undefined;
}

/** Wraps a lazily built SDK model in the route contract; the SDK keeps its default retries. */
function sdkRoute(route: RouteName, build: (ctx: RouteContext) => Promise<Built>): RouteFactory {
  return (ctx) => {
    const takes = ctx.inputs ?? catalogModel(route, ctx.vendor, ctx.model)?.inputs ?? ["text"];
    // Some SDKs (the gateway's) drop a 429's headers from the error they throw; keep them here.
    let limited: Headers | undefined;
    const seeing: typeof fetch = async (input, init) => {
      const res = await ctx.fetch(input, init);
      if (res.status === 429) limited = new Headers(res.headers);
      return res;
    };
    let built: Promise<Built> | undefined;
    const client: RouteClient = {
      async embed(kind: EmbedderInput, items) {
        if (!takes.includes(kind)) {
          throw new GroveIndexError(
            "invalid_input",
            `${ctx.model} on the ${route} route does not embed ${kind}`,
          );
        }
        built ??= build({ ...ctx, fetch: seeing });
        const b = await built;
        const call: Call = b.call?.(kind, items) ?? {
          values: items as string[],
          ...(b.providerOptions ? { providerOptions: b.providerOptions } : {}),
          ...(b.dimensions === undefined ? {} : { dimensions: b.dimensions }),
        };
        const { embedMany } = await loadPeer<typeof Ai>("ai");
        try {
          const result = await embedMany({
            model: b.model,
            values: call.values,
            ...(call.providerOptions ? { providerOptions: call.providerOptions } : {}),
            ...(call.dimensions === undefined ? {} : { dimensions: call.dimensions }),
          });
          const cost = b.cost?.(result);
          if (cost) ctx.record?.(cost);
          return result.embeddings;
        } catch (err) {
          if (limited && rateLimitedFrom(err)) throw new HttpStatusError(429, limited);
          throw err;
        }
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

const base64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
const dataUri = (mime: string, b: Uint8Array) => `data:${mime};base64,${base64(b)}`;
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

export const gateway = sdkRoute("gateway", async (ctx) => {
  const { createGateway } = await loadPeer<typeof import("@ai-sdk/gateway")>("@ai-sdk/gateway");
  const provider = createGateway({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  return {
    model: textModel(provider, `${ctx.vendor}/${ctx.model}`),
    providerOptions: {
      gateway: {
        only: [ctx.vendor],
        order: [ctx.vendor],
        zeroDataRetention: true,
        disallowPromptTraining: true,
      },
    },
    ...(resizable("gateway", ctx) ? { dimensions: ctx.dimension } : {}),
    cost: gatewayCost,
  };
});

export const openrouter = sdkRoute("openrouter", async (ctx) => {
  const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
  const provider = createOpenRouter({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  const make = provider.textEmbeddingModel ?? provider.embedding;
  return {
    model: make.call(provider, `${ctx.vendor}/${ctx.model}`, {
      provider: { only: [ctx.vendor], allow_fallbacks: false },
    }) as unknown as EmbeddingModel,
  };
});

export const openai = sdkRoute("openai", async (ctx) => {
  const { createOpenAI } = await loadPeer<typeof import("@ai-sdk/openai")>("@ai-sdk/openai");
  const provider = createOpenAI({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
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
    baseURL: ctx.baseURL,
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
  // The SDK posts to `${baseURL}/embed`; the catalog's host is the API root, whose v2 API it wants.
  const root = ctx.baseURL.replace(/\/+$/, "");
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
  const provider = createVoyage({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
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

export const mistral = sdkRoute("mistral", async (ctx) => {
  const { createMistral } = await import("@ai-sdk/mistral");
  const provider = createMistral({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  return { model: textModel(provider, ctx.model) };
});

export const bedrock = (ctx: RouteContext): RouteClient => {
  if (ctx.region === undefined || ctx.region === "") {
    throw new GroveIndexError("invalid_input", "the bedrock route needs a region");
  }
  const region = ctx.region;
  return sdkRoute("bedrock", async (c) => {
    const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
    // An explicit baseURL (the caller's, else the region's host), region and apiKey keep the SDK
    // from reading AWS_* variables or signing with SigV4.
    const provider = createAmazonBedrock({
      apiKey: c.key,
      region,
      baseURL: c.baseURL,
      fetch: c.fetch,
    });
    return {
      model: textModel(provider, c.model),
      providerOptions: { bedrock: { dimensions: c.dimension } },
    };
  })(ctx);
};
