import { embedMany } from "ai";
import type { EmbedderInput } from "../../embedder.ts";
import { GroveIndexError } from "../../errors.ts";
import { ROUTES } from "../catalog.ts";
import {
  HttpStatusError,
  type RouteClient,
  type RouteContext,
  type RouteFactory,
  rateLimitedFrom,
} from "../route.ts";

type EmbeddingModel = Parameters<typeof embedMany>[0]["model"];
type ProviderOptions = Parameters<typeof embedMany>[0]["providerOptions"];

interface Built {
  model: EmbeddingModel;
  providerOptions?: ProviderOptions;
}

/** Wraps a lazily built SDK model in the route contract; the SDK keeps its default retries. */
function sdkRoute(build: (ctx: RouteContext) => Promise<Built>): RouteFactory {
  return (ctx) => {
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
        if (kind !== "text") {
          throw new GroveIndexError("invalid_input", `this route embeds text only, not ${kind}`);
        }
        built ??= build({ ...ctx, fetch: seeing });
        const { model, providerOptions } = await built;
        try {
          const { embeddings } = await embedMany({
            model,
            values: items as string[],
            ...(providerOptions ? { providerOptions } : {}),
          });
          return embeddings;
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

export const gateway = sdkRoute(async (ctx) => {
  const { createGateway } = await import("ai");
  const provider = createGateway({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  return {
    model: textModel(provider, `${ctx.vendor}/${ctx.model}`),
    providerOptions: { gateway: { only: [ctx.vendor], order: [ctx.vendor] } },
  };
});

export const openrouter = sdkRoute(async (ctx) => {
  const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
  const provider = createOpenRouter({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  const make = provider.textEmbeddingModel ?? provider.embedding;
  return {
    model: make.call(provider, `${ctx.vendor}/${ctx.model}`, {
      provider: { only: [ctx.vendor], allow_fallbacks: false },
    }) as unknown as EmbeddingModel,
  };
});

export const openai = sdkRoute(async (ctx) => {
  const { createOpenAI } = await import("@ai-sdk/openai");
  const provider = createOpenAI({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  return {
    model: textModel(provider, ctx.model),
    providerOptions: { openai: { dimensions: ctx.dimension } },
  };
});

export const google = sdkRoute(async (ctx) => {
  const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
  const provider = createGoogleGenerativeAI({
    apiKey: ctx.key,
    baseURL: ctx.baseURL,
    fetch: ctx.fetch,
  });
  return {
    model: textModel(provider, ctx.model),
    providerOptions: { google: { outputDimensionality: ctx.dimension } },
  };
});

export const mistral = sdkRoute(async (ctx) => {
  const { createMistral } = await import("@ai-sdk/mistral");
  const provider = createMistral({ apiKey: ctx.key, baseURL: ctx.baseURL, fetch: ctx.fetch });
  return { model: textModel(provider, ctx.model) };
});

export const bedrock = (ctx: RouteContext): RouteClient => {
  if (ctx.region === undefined || ctx.region === "") {
    throw new GroveIndexError("invalid_input", "the bedrock route needs a region");
  }
  const region = ctx.region;
  return sdkRoute(async (c) => {
    const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
    // An explicit baseURL, region and apiKey keep the SDK from reading AWS_* variables or signing with SigV4.
    const baseURL =
      c.baseURL === ROUTES.bedrock.baseURL
        ? `https://bedrock-runtime.${region}.amazonaws.com`
        : c.baseURL;
    const provider = createAmazonBedrock({ apiKey: c.key, region, baseURL, fetch: c.fetch });
    return {
      model: textModel(provider, c.model),
      providerOptions: { bedrock: { dimensions: c.dimension } },
    };
  })(ctx);
};
