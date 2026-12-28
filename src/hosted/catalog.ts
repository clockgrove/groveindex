import type { EmbedderInput } from "../embedder.ts";
import type { HostedInput, Retention, RouteName } from "./route.ts";

export interface RouteInfo {
  baseUrl: string;
  /** Published most inputs one request may carry (see `source`). */
  maxInputs: number;
  /** How many single-request calls may run at once. */
  concurrency: number;
  source: string;
}

export const ROUTES: Record<RouteName, RouteInfo> = {
  cloudflare: {
    baseUrl: "https://api.cloudflare.com/client/v4",
    maxInputs: 1,
    concurrency: 1,
    source:
      "https://developers.cloudflare.com/workers-ai/models/embeddinggemma-2/ (one input per request here)",
  },
  openai: {
    baseUrl: "https://api.openai.com/v1",
    maxInputs: 2048,
    concurrency: 1,
    source:
      "https://platform.openai.com/docs/api-reference/embeddings/create (array of at most 2048)",
  },
  google: {
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    maxInputs: 100,
    concurrency: 1,
    source: "https://ai.google.dev/api/embeddings (batchEmbedContents takes at most 100 requests)",
  },
  mistral: {
    baseUrl: "https://api.mistral.ai/v1",
    maxInputs: 32,
    concurrency: 1,
    source:
      "https://docs.mistral.ai/api/endpoint/embeddings (Mistral's API reference states no per-request limit; 32 is kept as the route's batch size)",
  },
  bedrock: {
    baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
    maxInputs: 1,
    concurrency: 4,
    source:
      "https://docs.aws.amazon.com/nova/latest/nova2-userguide/embeddings-schema.html (one input per InvokeModel)",
  },
  cohere: {
    baseUrl: "https://api.cohere.com",
    maxInputs: 96,
    concurrency: 1,
    source: "https://docs.cohere.com/reference/embed (texts: at most 96 per call)",
  },
  voyage: {
    baseUrl: "https://api.voyageai.com/v1",
    maxInputs: 128,
    concurrency: 1,
    source:
      "voyage-ai-provider's embedding models take at most 128 values per call (maxEmbeddingsPerCall)",
  },
  jina: {
    baseUrl: "https://api.jina.ai/v1",
    maxInputs: 2048,
    concurrency: 1,
    source:
      "https://jina.ai/embeddings (up to 2048 sentences per request); https://api.jina.ai/openapi.json (POST /v1/embeddings)",
  },
  twelvelabs: {
    baseUrl: "https://api.twelvelabs.io/v1.3",
    maxInputs: 1,
    concurrency: 1,
    source: "https://docs.twelvelabs.io/ (each embed task takes one input)",
  },
  gateway: {
    baseUrl: "https://ai-gateway.vercel.sh/v3/ai",
    maxInputs: 32,
    concurrency: 1,
    source: "https://vercel.com/docs/ai-gateway (the upstream vendor's limit, see GATEWAY_LIMITS)",
  },
  openrouter: {
    baseUrl: "https://openrouter.ai/api/v1",
    maxInputs: 32,
    concurrency: 1,
    source:
      "https://openrouter.ai/docs/api-reference/embeddings (the upstream vendor's limit, see GATEWAY_LIMITS)",
  },
};

/** The route's own host when the caller names none; Bedrock's is the region's runtime host. */
export function defaultBaseURL(route: RouteName, region?: string): string {
  if (route === "bedrock" && region !== undefined && region !== "") {
    return `https://bedrock-runtime.${region}.amazonaws.com`;
  }
  return ROUTES[route].baseUrl;
}

/** A gateway or OpenRouter request goes to one host serving the vendor's model, and the vendor's limit applies. */
export const GATEWAY_LIMITS: Record<string, number> = {
  openai: 2048,
  google: 100,
  cohere: 96,
};

/** The most tokens a vendor takes in one request, over all its inputs. A token is at least one byte of UTF-8, so a request of no more bytes always fits. */
export const REQUEST_TOKENS: Record<string, number> = { openai: 300_000 };

/**
 * Models whose OpenRouter provider takes fewer inputs per request than the vendor's limit:
 * `google-vertex` takes one input per request for `google/gemini-embedding-2`.
 */
const OPENROUTER_MODEL_LIMITS: Record<string, number> = {
  "google/gemini-embedding-2@google-vertex": 1,
};

/** Models of the cloudflare route that take many texts in one request. */
const CLOUDFLARE_BATCH = 100;

/** On openrouter a per-provider limit applies only to that provider; `provider` defaults to the zero-retention pin. */
export function maxInputsFor(
  route: RouteName,
  vendor: string,
  model?: string,
  provider?: string,
): number {
  if (route === "openrouter" && model !== undefined) {
    const pinned = provider ?? openrouterProvider(vendor, model);
    const own = OPENROUTER_MODEL_LIMITS[`${vendor}/${model}@${pinned}`];
    if (own !== undefined) return own;
  }
  if (route === "cloudflare" && model !== undefined && isBge(model)) return CLOUDFLARE_BATCH;
  if (
    route === "gateway" ||
    route === "openrouter" ||
    (model !== undefined && catalogModel(route, vendor, model)?.vendorPath !== undefined)
  ) {
    const limit = GATEWAY_LIMITS[vendor];
    return typeof limit === "number" ? limit : ROUTES[route].maxInputs;
  }
  return ROUTES[route].maxInputs;
}

export interface CatalogModel {
  route: RouteName;
  vendor: string;
  model: string;
  /** The model's version, or its name when the vendor publishes no separate version. */
  version: string;
  inputs: HostedInput[];
  dims: number;
  contextTokens?: number;
  /** Other dimensions the model can be asked for. */
  allowedDims: number[];
  dtype: "float32";
  /** Inputs the model embeds as asynchronous jobs rather than in one request. */
  jobInputs?: EmbedderInput[];
  /** OpenRouter's provider slug the openrouter route pins. */
  provider?: string;
  /** The OpenRouter provider slug pinned under `retention: "provider-terms"`, where it differs from `provider`. */
  retainingProvider?: string;
  /** Cloudflare AI Gateway's path to the vendor's own API, for a model the vendor serves under its own retention terms. */
  vendorPath?: string;
}

const m = (
  route: RouteName,
  vendor: string,
  model: string,
  dims: number,
  inputs: HostedInput[] = ["text"],
  allowedDims: number[] = [],
  jobInputs?: EmbedderInput[],
): CatalogModel => ({
  route,
  vendor,
  model,
  version: model,
  inputs,
  dims,
  allowedDims: [dims, ...allowedDims],
  dtype: "float32",
  ...(jobInputs === undefined ? {} : { jobInputs }),
});

/** An English BGE model, whose vectors are read at the first token (`cls`), as its authors do. */
export const isBge = (model: string) => /^bge-.*-en-/.test(model);

const bge = (model: string, dims: number): CatalogModel => ({
  ...m("cloudflare", "baai", model, dims),
  version: `${model}+cls`,
  contextTokens: 512,
});

export const MARENGO_DIMENSION = 512;
export const VOYAGE_MULTIMODAL_DIMENSION = 1024;

const both: HostedInput[] = ["text", "image"];

// OpenRouter's model id split at the first "/"; dimensions come from the native catalog row of
// the same model or from OpenRouter's model description.
const OPENROUTER: [string, string, number, EmbedderInput[], number[], string, string?][] = [
  ["cohere", "embed-5-fast", 2048, ["text", "image"], [256, 512, 768, 1024, 1536], "cohere"],
  ["cohere", "embed-5-pro", 2048, ["text", "image"], [256, 512, 768, 1024, 1536], "cohere"],
  [
    "google",
    "gemini-embedding-2",
    3072,
    ["text", "image"],
    [768, 1536],
    "google-vertex",
    "google-ai-studio",
  ],
  ["mongodb", "voyage-multimodal-3.5", 1024, ["text", "image"], [], "voyageai"],
  ["mongodb", "voyage-4", 1024, ["text"], [256, 512, 2048], "voyageai"],
  ["openai", "text-embedding-3-large", 3072, ["text"], [256, 1024], "azure", "openai"],
  ["openai", "text-embedding-3-small", 1536, ["text"], [512], "azure", "openai"],
];

export const CATALOG: readonly CatalogModel[] = [
  bge("bge-small-en-v1.5", 384),
  bge("bge-base-en-v1.5", 768),
  bge("bge-large-en-v1.5", 1024),
  { ...m("cloudflare", "baai", "bge-m3", 1024), contextTokens: 60000 },
  { ...m("cloudflare", "pfnet", "plamo-embedding-1b", 2048), contextTokens: 4096 },
  { ...m("cloudflare", "qwen", "qwen3-embedding-0.6b", 1024), contextTokens: 8192 },
  {
    ...m(
      "cloudflare",
      "google",
      "embeddinggemma-2",
      768,
      ["text", "image", "audio", "video"],
      [128, 256, 512],
    ),
    contextTokens: 8192,
  },
  {
    ...m(
      "cloudflare",
      "google",
      "gemini-embedding-2",
      3072,
      ["text", "image", "audio", "video"],
      [768, 1536],
    ),
    vendorPath: "google-ai-studio/v1beta",
  },
  {
    ...m("cloudflare", "openai", "text-embedding-3-large", 3072, ["text"], [256, 1024]),
    vendorPath: "openai",
  },
  m("openai", "openai", "text-embedding-3-large", 3072, ["text"], [256, 1024]),
  m(
    "google",
    "google",
    "gemini-embedding-2",
    3072,
    ["text", "image", "audio", "video"],
    [768, 1536],
  ),
  // Mistral's API reference takes strings and image_url chunks for embeddings and no video input, so this route offers text and
  // image and refuses video (maintainer decision on #53, 2026-12-20); video joins when Mistral documents a request shape.
  m("mistral", "mistral", "mistral-multimodal-embed", 1024, both),
  m("cohere", "cohere", "embed-v5.0-pro", 2048, both, [256, 512, 768, 1024, 1536]),
  m("cohere", "cohere", "embed-v5.0-fast", 2048, both, [256, 512, 768, 1024, 1536]),
  m("voyage", "voyage", "voyage-4", 1024, ["text"], [256, 512, 2048]),
  m("voyage", "voyage", "voyage-multimodal-3.5", VOYAGE_MULTIMODAL_DIMENSION, both),
  m("jina", "jina", "jina-embeddings-v4", 2048, both, [128, 256, 512, 1024]),
  m(
    "bedrock",
    "amazon",
    "amazon.nova-2-multimodal-embeddings-v1:0",
    3072,
    ["text", "image", "document", "audio", "video"],
    [1024, 384, 256],
  ),
  m(
    "twelvelabs",
    "twelvelabs",
    "marengo3.5",
    MARENGO_DIMENSION,
    ["text", "image", "audio", "video"],
    [],
    ["image", "audio", "video"],
  ),
  m("gateway", "openai", "text-embedding-3-large", 3072, ["text"], [256, 1024]),
  m("gateway", "google", "gemini-embedding-2", 3072, ["text"], [768, 1536]),
  ...OPENROUTER.map(([vendor, model, dims, inputs, more, provider, retainingProvider]) => ({
    ...m("openrouter", vendor, model, dims, inputs, more),
    provider,
    ...(retainingProvider === undefined ? {} : { retainingProvider }),
  })),
];

export function catalogModel(route: RouteName, vendor: string, model: string) {
  return CATALOG.find((c) => c.route === route && c.vendor === vendor && c.model === model);
}

/** An unlisted model requires an explicit dimension. Omit it only for known fixed-size models. */
export function resizable(model: CatalogModel | undefined) {
  return model?.allowedDims.length !== 1;
}

/**
 * The provider slug that serves each OpenRouter embedding model outside the catalog, from
 * `GET https://openrouter.ai/api/v1/models/{id}/endpoints` (docs/openrouter.md): the slug matching
 * the model's namespace, else the first listed. A model's namespace is often not its provider's slug.
 */
const OPENROUTER_PROVIDERS: Record<string, string> = {
  "mistralai/codestral-embed-2505": "mistral",
  "mongodb/voyage-4-large": "voyageai",
  "mongodb/voyage-4-lite": "voyageai",
  "mongodb/voyage-code-4": "voyageai",
  "nvidia/nemotron-3.5-embed-1b": "deepinfra",
  "perplexity/pplx-embed-v1-0.6b": "perplexity",
  "perplexity/pplx-embed-v1-4b": "perplexity",
  "perplexity/pplx-embed-v2-context-0.6b": "perplexity",
  "perplexity/pplx-embed-v2-context-9b": "perplexity",
  "qwen/qwen3-embedding-4b": "deepinfra",
  "qwen/qwen3-embedding-8b": "deepinfra",
};

/** The OpenRouter provider slug listed for a model, catalogued or not; undefined for a model OpenRouter's list did not have. */
export function openrouterProvider(
  vendor: string,
  model: string,
  retention: Retention = "zero",
): string | undefined {
  const row = catalogModel("openrouter", vendor, model);
  if (retention === "provider-terms" && row?.retainingProvider !== undefined) {
    return row.retainingProvider;
  }
  return row?.provider ?? OPENROUTER_PROVIDERS[`${vendor}/${model}`];
}
