import type { EmbedderInput } from "../embedder.ts";
import type { HostedInput, RouteName } from "./route.ts";

export interface RouteInfo {
  baseURL: string;
  /** Published most inputs one request may carry (see `source`). */
  maxInputs: number;
  /** How many single-request calls may run at once. */
  concurrency: number;
  source: string;
}

export const ROUTES: Record<RouteName, RouteInfo> = {
  openai: {
    baseURL: "https://api.openai.com/v1",
    maxInputs: 2048,
    concurrency: 1,
    source:
      "https://platform.openai.com/docs/api-reference/embeddings/create (array of at most 2048)",
  },
  google: {
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    maxInputs: 100,
    concurrency: 1,
    source: "https://ai.google.dev/api/embeddings (batchEmbedContents takes at most 100 requests)",
  },
  mistral: {
    baseURL: "https://api.mistral.ai/v1",
    maxInputs: 32,
    concurrency: 1,
    source:
      "https://docs.mistral.ai/api/endpoint/embeddings (Mistral's API reference states no per-request limit; 32 is kept as the route's batch size)",
  },
  bedrock: {
    baseURL: "https://bedrock-runtime.us-east-1.amazonaws.com",
    maxInputs: 1,
    concurrency: 4,
    source:
      "https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-titan-embed-mm.html and https://docs.aws.amazon.com/nova/latest/nova2-userguide/embeddings-schema.html (one input per InvokeModel)",
  },
  cohere: {
    baseURL: "https://api.cohere.com",
    maxInputs: 96,
    concurrency: 1,
    source: "https://docs.cohere.com/reference/embed (texts: at most 96 per call)",
  },
  voyage: {
    baseURL: "https://api.voyageai.com/v1",
    maxInputs: 128,
    concurrency: 1,
    source:
      "voyage-ai-provider's embedding models take at most 128 values per call (maxEmbeddingsPerCall)",
  },
  jina: {
    baseURL: "https://api.jina.ai/v1",
    maxInputs: 2048,
    concurrency: 1,
    source:
      "https://jina.ai/embeddings (up to 2048 sentences per request); https://api.jina.ai/openapi.json (POST /v1/embeddings)",
  },
  twelvelabs: {
    baseURL: "https://api.twelvelabs.io/v1.3",
    maxInputs: 1,
    concurrency: 1,
    source: "https://docs.twelvelabs.io/ (each embed task takes one input)",
  },
  gateway: {
    baseURL: "https://ai-gateway.vercel.sh/v3/ai",
    maxInputs: 32,
    concurrency: 1,
    source: "https://vercel.com/docs/ai-gateway (the upstream vendor's limit, see GATEWAY_LIMITS)",
  },
  openrouter: {
    baseURL: "https://openrouter.ai/api/v1",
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
  return ROUTES[route].baseURL;
}

/** A gateway or OpenRouter request goes to one upstream vendor, whose limit applies. */
export const GATEWAY_LIMITS: Record<string, number> = {
  openai: 2048,
  google: 100,
  mistral: 32,
  cohere: 96,
  voyage: 1000,
};

export function maxInputsFor(route: RouteName, vendor: string): number {
  if (route === "gateway" || route === "openrouter") {
    return GATEWAY_LIMITS[vendor] ?? ROUTES[route].maxInputs;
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
  /** Other dimensions the model can be asked for. */
  allowedDims: number[];
  dtype: "float32";
  /** Inputs the model embeds as asynchronous jobs rather than in one request. */
  jobInputs?: EmbedderInput[];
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

const both: HostedInput[] = ["text", "image"];
const THROUGH_GATEWAY = (route: "gateway" | "openrouter"): CatalogModel[] => [
  m(route, "openai", "text-embedding-3-small", 1536, ["text"], [512]),
  m(route, "google", "gemini-embedding-001", 3072, ["text"], [768, 1536]),
  m(route, "mistral", "mistral-embed", 1024),
  m(route, "cohere", "embed-v4.0", 1536, ["text"], [256, 512, 1024]),
];

export const CATALOG: readonly CatalogModel[] = [
  m("openai", "openai", "text-embedding-3-small", 1536, ["text"], [512]),
  m("openai", "openai", "text-embedding-3-large", 3072, ["text"], [256, 1024]),
  m("google", "google", "gemini-embedding-001", 3072, ["text"], [768, 1536]),
  m(
    "google",
    "google",
    "gemini-embedding-2",
    3072,
    ["text", "image", "audio", "video"],
    [768, 1536],
  ),
  m("mistral", "mistral", "mistral-embed", 1024),
  // Mistral's API reference takes strings and image_url chunks for embeddings and no video input, so this route offers text and
  // image and refuses video (maintainer decision on #53, 2026-12-20); video joins when Mistral documents a request shape.
  m("mistral", "mistral", "mistral-multimodal-embed", 1024, both),
  m("cohere", "cohere", "embed-v4.0", 1536, both, [256, 512, 1024]),
  m("cohere", "cohere", "embed-v5.0-pro", 2048, both, [256, 512, 768, 1024, 1536]),
  m("cohere", "cohere", "embed-v5.0-fast", 2048, both, [256, 512, 768, 1024, 1536]),
  m("cohere", "cohere", "embed-english-v3.0", 1024),
  m("voyage", "voyage", "voyage-3.5", 1024, ["text"], [256, 512, 2048]),
  m("voyage", "voyage", "voyage-3.5-lite", 1024, ["text"], [256, 512, 2048]),
  m("voyage", "voyage", "voyage-4", 1024, ["text"], [256, 512, 2048]),
  m("voyage", "voyage", "voyage-multimodal-3", 1024, both),
  m("voyage", "voyage", "voyage-multimodal-3.5", 1024, both),
  m("jina", "jina", "jina-embeddings-v4", 2048, both, [128, 256, 512, 1024]),
  m("jina", "jina", "jina-clip-v2", 1024, both, [64, 128, 256, 512, 768]),
  m("bedrock", "amazon", "amazon.titan-embed-text-v2:0", 1024, ["text"], [256, 512]),
  m("bedrock", "amazon", "amazon.titan-embed-image-v1", 1024, both, [256, 384]),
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
    "marengo3.0",
    512,
    ["text", "image", "audio", "video"],
    [],
    ["audio", "video"],
  ),
  m(
    "twelvelabs",
    "twelvelabs",
    "marengo3.5",
    512,
    ["text", "image", "audio", "video"],
    [],
    ["image", "audio", "video"],
  ),
  ...THROUGH_GATEWAY("gateway"),
  m("gateway", "openai", "text-embedding-3-large", 3072, ["text"], [256, 1024]),
  m("gateway", "google", "gemini-embedding-2", 3072, ["text"], [768, 1536]),
  m("gateway", "voyage", "voyage-3.5", 1024, ["text"], [256, 512, 2048]),
  m("gateway", "voyage", "voyage-4", 1024, ["text"], [256, 512, 2048]),
  ...THROUGH_GATEWAY("openrouter"),
];

export function catalogModel(route: RouteName, vendor: string, model: string) {
  return CATALOG.find((c) => c.route === route && c.vendor === vendor && c.model === model);
}
