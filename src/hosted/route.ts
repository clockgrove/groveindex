import type { EmbedderInput } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";

/** Whether a gateway request asks for zero data retention, or accepts the serving host's own terms. */
export type Retention = "zero" | "provider-terms";

/** What a hosted model may take: the engine's inputs, and document pages (each a page image). */
export type HostedInput = EmbedderInput | "document";

export type RouteName =
  | "cloudflare"
  | "gateway"
  | "openrouter"
  | "openai"
  | "google"
  | "mistral"
  | "bedrock"
  | "cohere"
  | "voyage"
  | "jina"
  | "twelvelabs";

export const ROUTE_NAMES: readonly RouteName[] = [
  "cloudflare",
  "gateway",
  "openrouter",
  "openai",
  "google",
  "mistral",
  "bedrock",
  "cohere",
  "voyage",
  "jina",
  "twelvelabs",
];

/** What one response reported it cost: `usd` in US dollars as the route's response states it; `billedUnits` the vendor's billed units, e.g. `{ inputTokens, imageTokens }`. */
export interface RouteCost {
  usd?: number;
  billedUnits?: Record<string, number>;
}

/** What a route needs to build a client; the key is handed over explicitly, never read from a default variable. */
export interface RouteContext {
  key: string;
  vendor: string;
  model: string;
  dimension: number;
  baseUrl: string;
  retention: Retention;
  fetch: typeof fetch;
  region?: string;
  cloudflare?: { accountId: string; gatewayId: string };
  /** Route only to providers that do not collect data (openrouter only). */
  dataCollection?: "deny";
  /** The OpenRouter provider slug to pin (openrouter only). */
  provider?: string;
  /** A named AWS profile (bedrock only); `key` is then empty. */
  profile?: string;
  /** Test seam: the SDK's HTTP handler, for routes whose SDK takes one. */
  requestHandler?: unknown;
  /** The kinds the embedder declared it takes; a route falls back to the catalog's, then text only. */
  inputs?: readonly EmbedderInput[];
  /** A route calls it once per successful response that reports a cost. */
  record?: (cost: RouteCost) => void;
  /** Benchmark recording of one validated Workers AI result and its request body. */
  recordCloudflare?: (body: string, vector: number[]) => void;
}

/** One route's client: raw (not yet normalised) vectors, one per item, for at most the route's batch limit. */
export interface RouteClient {
  embed(
    kind: HostedInput,
    items: (string | Uint8Array)[],
  ): Promise<number[][] | { vectors: number[][]; usage?: RouteUsage }>;
  jobs?: {
    submit(kind: EmbedderInput, media: Uint8Array): Promise<string>;
    poll(job: string): Promise<RouteJobStatus>;
  };
}

export function unsupportedDimension(route: RouteName, { vendor, model, dimension }: RouteContext) {
  return new GroveIndexError(
    "invalid_input",
    `Cannot request ${dimension} dimensions for ${route} model ${vendor}/${model}`,
  );
}

/** What a service reports for one request; never estimated. */
export interface RouteUsage {
  promptTokens?: number;
  cost?: number;
  isByok?: boolean;
}

/** A job's state with raw (not yet normalised) segment vectors. */
export type RouteJobStatus =
  | { status: "processing" }
  | { status: "ready"; segments: { startS?: number; endS?: number; vector: number[] }[] }
  | { status: "failed"; reason: string };

/** The account and gateway of the cloudflare route, from the variables that hold them. */
export function cloudflareIds(
  names: { accountIdEnv?: string; gatewayIdEnv?: string },
  env: Record<string, string | undefined>,
): { accountId: string; gatewayId: string } {
  const identifier = (name: string) => {
    const value = env[name];
    if (!value)
      throw new GroveIndexError(
        "credential_missing",
        `the environment variable ${name} is not set`,
      );
    if (!/^[a-zA-Z0-9_-]+$/.test(value))
      throw new GroveIndexError("invalid_input", `invalid Cloudflare identifier in ${name}`);
    return value;
  };
  return {
    accountId: identifier(names.accountIdEnv ?? "CLOUDFLARE_ACCOUNT_ID"),
    gatewayId: identifier(names.gatewayIdEnv ?? "CLOUDFLARE_GATEWAY_ID"),
  };
}

export type RouteFactory = (ctx: RouteContext) => RouteClient;

export async function loadRoute(name: RouteName): Promise<RouteFactory> {
  switch (name) {
    case "gateway":
    case "openai":
    case "google":
    case "cohere":
    case "voyage":
      return (await import("./routes/ai-sdk.ts"))[name];
    case "openrouter":
      return (await import("./routes/openrouter.ts")).openrouter;
    case "bedrock":
      return (await import("./routes/bedrock.ts")).bedrock;
    case "mistral":
      return (await import("./routes/mistral.ts")).mistral;
    case "cloudflare":
      return (await import("./routes/cloudflare.ts")).cloudflare;
    case "jina":
      return (await import("./routes/jina.ts")).jina;
    case "twelvelabs":
      return (await import("./routes/twelvelabs.ts")).twelvelabs;
  }
}

/** A plain-fetch route's failed response, shaped so `rateLimitedFrom` reads it. */
export class HttpStatusError extends Error {
  readonly status: number;
  readonly responseHeaders: Record<string, string>;
  constructor(status: number, headers: Headers | Record<string, string>, message?: string) {
    super(message ?? `HTTP ${status}`);
    this.name = "HttpStatusError";
    this.status = status;
    this.responseHeaders = headersRecord(headers);
  }
  static async from(res: Response): Promise<HttpStatusError> {
    const body = await res.text().catch(() => "");
    return new HttpStatusError(
      res.status,
      res.headers,
      `HTTP ${res.status}${body ? `: ${body.slice(0, 200)}` : ""}`,
    );
  }
}

export class RejectedKeyError extends HttpStatusError {}

function headersRecord(h: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h || typeof h !== "object") return out;
  if (typeof (h as Headers).forEach === "function" && typeof (h as Headers).get === "function") {
    (h as Headers).forEach((v, k) => {
      out[k.toLowerCase()] = v;
    });
    return out;
  }
  for (const [k, v] of Object.entries(h)) if (typeof v === "string") out[k.toLowerCase()] = v;
  return out;
}

function statusOf(e: Record<string, unknown>): number | undefined {
  if (typeof e.statusCode === "number") return e.statusCode;
  if (typeof e.status === "number") return e.status;
  const r = e.response as { status?: unknown } | undefined;
  if (typeof r?.status === "number") return r.status;
  const aws = (e.$metadata as { httpStatusCode?: unknown } | undefined)?.httpStatusCode;
  return typeof aws === "number" ? aws : undefined;
}

/** The failed call's HTTP status on any common SDK error shape, also under a retry wrapper. */
export function statusFrom(err: unknown, depth = 0): number | undefined {
  if (!err || typeof err !== "object" || depth > 4) return undefined;
  const e = err as Record<string, unknown>;
  return statusOf(e) ?? statusFrom(e.lastError, depth + 1) ?? statusFrom(e.cause, depth + 1);
}

/** AWS's names for a request signed with keys it does not accept (HTTP 403). */
const AWS_REJECTED = new Set(["UnrecognizedClientException", "InvalidSignatureException"]);

/** Whether the service refused the caller's key: a 401, AWS's unrecognised keys, or Google's API_KEY_INVALID (HTTP 400). */
export function keyRejected(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== "object" || depth > 4) return false;
  const e = err as Record<string, unknown>;
  const status = statusOf(e);
  if (status === 401 || err instanceof RejectedKeyError) return true;
  if (status === 403 && AWS_REJECTED.has(String(e.name))) return true;
  if (status === 400 && `${e.message} ${e.responseBody ?? ""}`.includes("API_KEY_INVALID")) {
    return true;
  }
  return keyRejected(e.lastError, depth + 1) || keyRejected(e.cause, depth + 1);
}

function errorHeaders(e: Record<string, unknown>) {
  const r = e.response as { headers?: unknown } | undefined;
  return {
    ...headersRecord(r?.headers),
    ...headersRecord(e.headers),
    ...headersRecord(e.responseHeaders),
  };
}

export function retryAfterMs(headers: Headers | Record<string, string>): number | undefined {
  const h = headersRecord(headers);
  const ms = Number(h["retry-after-ms"]);
  if (h["retry-after-ms"]?.trim() && Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  const ra = h["retry-after"];
  if (ra === undefined) return undefined;
  const s = Number(ra);
  if (ra.trim() === "") return undefined;
  if (Number.isFinite(s)) return s >= 0 ? Math.round(s * 1000) : undefined;
  const at = Date.parse(ra);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/** A 429 (on any common SDK error shape, also under a retry wrapper) as `rate_limited`; anything else is undefined. */
export function rateLimitedFrom(err: unknown, depth = 0): GroveIndexError | undefined {
  if (!err || typeof err !== "object" || depth > 4) return undefined;
  const e = err as Record<string, unknown>;
  if (statusOf(e) === 429) {
    const ms = retryAfterMs(errorHeaders(e));
    return new GroveIndexError("rate_limited", "the embedding service is rate limiting this key", {
      hint: ms === undefined ? "retry later" : `retry after ${ms} ms`,
      details: { retryAfterMs: ms },
    });
  }
  return rateLimitedFrom(e.lastError, depth + 1) ?? rateLimitedFrom(e.cause, depth + 1);
}
