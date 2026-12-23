import type * as Ai from "ai";
import { readFetch, withDeadline } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import type { Reranker } from "../rerank.ts";
import { ROUTES } from "./catalog.ts";
import { loadPeer } from "./peer.ts";
import { cloudflareGateway, type Retention, type RouteContext } from "./route.ts";
import { runCloudflare } from "./routes/cloudflare.ts";
import { openrouterClient } from "./routes/openrouter.ts";

interface HostedRerankerInfo {
  /** A decision model answers one yes-or-no question per passage; a reranking model scores them itself. */
  kind: "decision" | "reranking";
  /** Whether a request can ask the route to keep nothing. */
  zeroRetention: boolean;
  /** The OpenRouter provider slug a request is pinned to. */
  provider?: string;
  /** The tokens the route takes in one request, where the passages of a search can exceed it. */
  contextTokens?: number;
}

/** The hosted rerankers, by `<route>/<vendor>/<model>`. */
export const HOSTED_RERANKERS = {
  "gateway/typesafe-ai/jev-1.16.0": { kind: "decision", zeroRetention: true },
  "gateway/voyage/rerank-3": { kind: "reranking", zeroRetention: false },
  "openrouter/typesafe/jev-1.16": { kind: "decision", zeroRetention: true, provider: "typesafe" },
  "openrouter/mongodb/rerank-3": { kind: "reranking", zeroRetention: false, provider: "voyageai" },
  "openrouter/mongodb/rerank-3-lite": {
    kind: "reranking",
    zeroRetention: false,
    provider: "voyageai",
  },
  "openrouter/cohere/rerank-5-pro": { kind: "reranking", zeroRetention: true, provider: "cohere" },
  "openrouter/cohere/rerank-5-fast": { kind: "reranking", zeroRetention: true, provider: "cohere" },
  // Cloudflare lists Jev as keeping nothing, but no request can ask for it: catalog models do not
  // read `cf-aig-zdr` (https://developers.cloudflare.com/agents/models/ai-sdk/).
  "cloudflare/typesafe/jev-1.14.0": {
    kind: "decision",
    zeroRetention: false,
    contextTokens: 32_000,
  },
} as const satisfies Record<string, HostedRerankerInfo>;

/** Rerankers the document bench can score and nothing else can name, by `<route>/<vendor>/<model>`. */
export const UNOFFERED_RERANKERS = {
  "cloudflare/baai/bge-reranker-base": { kind: "reranking", zeroRetention: true },
  "cloudflare/baai/bge-reranker-base-v2": { kind: "reranking", zeroRetention: true },
} as const satisfies Record<string, HostedRerankerInfo>;

/** Short names for two of them. */
const SHORT_NAMES = {
  jev: "gateway/typesafe-ai/jev-1.16.0",
  voyage: "gateway/voyage/rerank-3",
} as const satisfies Record<string, keyof typeof HOSTED_RERANKERS>;

export type HostedRerankerName = keyof typeof HOSTED_RERANKERS | "jev" | "voyage";

/** Every name `hostedReranker` takes, the short ones first. */
export const RERANKER_NAMES = [
  ...Object.keys(SHORT_NAMES),
  ...Object.keys(HOSTED_RERANKERS),
] as HostedRerankerName[];

const KEY_ENV = {
  gateway: "AI_GATEWAY_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  cloudflare: "CLOUDFLARE_API_TOKEN",
} as const;

type RerankerRoute = keyof typeof KEY_ENV;

export interface HostedRerankerOptions {
  /** The environment variable holding the route's key; when absent `AI_GATEWAY_API_KEY`, `OPENROUTER_API_KEY` or `CLOUDFLARE_API_TOKEN`. */
  keyEnv?: string;
  /** Cloudflare identifier variable names, defaulting to CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_GATEWAY_ID. */
  accountIdEnv?: string;
  gatewayIdEnv?: string;
  /** `"zero"` (default) asks for zero data retention. A model that cannot be asked for it on its route needs `"provider-terms"`. */
  retention?: Retention;
  /** How long to wait for the scores, in milliseconds; 5,000 when absent. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  /** Another address for the route; not on cloudflare. */
  baseUrl?: string;
  /** Called after each request with what the route reported: the tokens read and the dollars charged. */
  onUsage?: (usage: HostedRerankerUsage) => void;
}

export interface HostedRerankerUsage {
  /** `<vendor>/<model>`. */
  model: string;
  /** Passages in the request. */
  count: number;
  promptTokens?: number;
  usd?: number;
}

/** What a route needs for one request. */
interface Call extends HostedRerankerInfo {
  model: string;
  apiKey: string;
  retention: Retention;
  timeoutMs: number;
  fetch: typeof fetch;
  baseUrl?: string;
  cloudflare?: RouteContext["cloudflare"];
  report: (count: number, usage: { promptTokens?: unknown; usd?: unknown }) => void;
}

type Score = (call: Call, query: string, texts: string[]) => Promise<number[]>;

const question = (i: number) => `Does passages[${i}] contain the answer to the query?`;

/** The state and questions a decision model reads, in TypeSafe's own shape. */
function decision(query: string, texts: string[]) {
  return {
    state: { query, passages: texts },
    questions: Object.fromEntries(
      texts.map((_, i) => [`p${i}`, { type: "noul" as const, instructions: question(i) }]),
    ),
  };
}

function probabilities(answers: unknown, count: number): number[] {
  const given = (answers ?? {}) as Record<string, { type?: unknown; noul?: unknown } | undefined>;
  return Array.from({ length: count }, (_, i) => {
    const answer = given[`p${i}`];
    return answer?.type === "noul" && typeof answer.noul === "number" ? answer.noul : Number.NaN;
  });
}

const inGivenOrder = (ranking: { index: number; score: number }[], count: number): number[] => {
  const scores = new Array<number>(count).fill(Number.NaN);
  for (const { index, score } of ranking) scores[index] = score;
  return scores;
};

const gateway: Score = async (call, query, texts) => {
  const { createGateway } = await loadPeer<typeof import("@ai-sdk/gateway")>("@ai-sdk/gateway");
  const { rerank, experimental_decide: decide } = await loadPeer<typeof Ai>("ai");
  const provider = createGateway({
    apiKey: call.apiKey,
    // The SDK's own default otherwise: the embeddings route's older address has no decision models.
    ...(call.baseUrl !== undefined && { baseURL: call.baseUrl }),
    fetch: call.fetch,
  });
  const shared = {
    maxRetries: 1,
    providerOptions: {
      gateway: {
        ...(call.retention === "zero" && { zeroDataRetention: true }),
        disallowPromptTraining: true,
      },
    },
  };
  const report = (metadata: Record<string, unknown> | undefined) => {
    const cost = (metadata?.gateway as { cost?: unknown } | undefined)?.cost;
    const usd = typeof cost === "string" && cost.trim() !== "" ? Number(cost) : cost;
    call.report(texts.length, { usd });
  };
  if (call.kind === "reranking") {
    const result = await rerank({
      model: provider.rerankingModel(call.model),
      query,
      documents: texts,
      ...shared,
    });
    report(result.providerMetadata);
    return inGivenOrder(
      result.ranking.map(({ originalIndex, score }) => ({ index: originalIndex, score })),
      texts.length,
    );
  }
  const result = await decide({
    model: provider.decisionModel(call.model),
    state: { query, passages: texts },
    questions: Object.fromEntries(
      texts.map((_, i) => [`p${i}`, { type: "boolean" as const, instructions: question(i) }]),
    ),
    ...shared,
  });
  report(result.providerMetadata);
  return texts.map((_, i) => {
    const answer = result.answers[`p${i}`];
    return answer?.type === "boolean" ? answer.probability : Number.NaN;
  });
};

const openrouter: Score = async (call, query, texts) => {
  const client = await openrouterClient(
    call.apiKey,
    call.baseUrl ?? ROUTES.openrouter.baseUrl,
    call.fetch,
  );
  const provider = {
    only: [call.provider as string],
    allowFallbacks: false,
    ...(call.retention === "zero" && { zdr: true }),
  };
  // The SDK's own retries go on for an hour, whether or not the search still waits.
  const options = {
    retries: {
      strategy: "backoff" as const,
      backoff: {
        initialInterval: 500,
        maxInterval: call.timeoutMs,
        exponent: 1.5,
        maxElapsedTime: call.timeoutMs,
      },
      retryConnectionErrors: false,
    },
    retryCodes: ["429", "5XX"],
  };
  if (call.kind === "decision") {
    const result = await client.decisions.create(
      { decisionsV1Request: { model: call.model, provider, ...decision(query, texts) } },
      options,
    );
    call.report(texts.length, { promptTokens: result.usage.inputTokens, usd: result.usage.cost });
    return probabilities(result.answers, texts.length);
  }
  const result = await client.rerank.rerank(
    { requestBody: { model: call.model, provider, query, documents: texts } },
    options,
  );
  if (typeof result === "string") {
    throw new GroveIndexError("remote_failed", "openrouter returned a body that is not JSON");
  }
  call.report(texts.length, { promptTokens: result.usage?.totalTokens, usd: result.usage?.cost });
  return inGivenOrder(
    result.results.map(({ index, relevanceScore }) => ({ index, score: relevanceScore })),
    texts.length,
  );
};

/**
 * Splits the passages into requests of at most `limit` UTF-8 bytes. No token is shorter than a
 * byte, so each fits a context of that many tokens; TypeSafe publishes no tokenizer to count with.
 */
function withinContext(
  model: string,
  limit: number,
  query: string,
  texts: string[],
): { body: string; count: number }[] {
  const serialize = (passages: string[]) =>
    JSON.stringify({ model, input: decision(query, passages) });
  const fits = (passages: string[]) => Buffer.byteLength(serialize(passages)) <= limit;
  if (!fits([""])) {
    throw new GroveIndexError("invalid_input", `the query is too long for ${model}`);
  }
  const requests: string[][] = [];
  for (let text of texts) {
    if (!fits([text])) {
      // The longest beginning that fits.
      let [low, high] = [0, text.length];
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (fits([text.slice(0, middle)])) low = middle;
        else high = middle - 1;
      }
      text = text.slice(0, low);
    }
    const last = requests.at(-1);
    if (last && fits([...last, text])) last.push(text);
    else requests.push([text]);
  }
  return requests.map((passages) => ({ body: serialize(passages), count: passages.length }));
}

const cloudflare: Score = async (call, query, texts) => {
  const { cloudflare: account, contextTokens = Infinity } = call;
  if (!account) throw new GroveIndexError("invalid_input", "missing Cloudflare gateway");
  const context = {
    key: call.apiKey,
    retention: call.retention,
    fetch: call.fetch,
    baseUrl: ROUTES.cloudflare.baseUrl,
  };
  if (call.kind === "reranking") {
    // Workers AI takes the model in the path and refuses an empty text.
    const body = JSON.stringify({
      query,
      contexts: texts.map((text) => ({ text: text || " " })),
      top_k: texts.length,
    });
    const result = await runCloudflare(context, account, `run/@cf/${call.model}`, body);
    const usage = result.usage as { prompt_tokens?: unknown } | undefined;
    call.report(texts.length, { promptTokens: usage?.prompt_tokens });
    const ranking = Array.isArray(result.response) ? result.response : [];
    return inGivenOrder(
      ranking.map(({ id, score }) => ({ index: id, score })),
      texts.length,
    );
  }
  const scores = await Promise.all(
    withinContext(call.model, contextTokens, query, texts).map(async ({ body, count }) => {
      const result = await runCloudflare(context, account, "run", body);
      const usage = result.usage as { input_tokens?: unknown } | undefined;
      call.report(count, { promptTokens: usage?.input_tokens });
      return probabilities(result.answers, count);
    }),
  );
  return scores.flat();
};

const ROUTE_SCORES: Record<RerankerRoute, Score> = { gateway, openrouter, cloudflare };

/** A reranker on a hosted route: each words search sends it the query and the leading documents' passages. */
export function hostedReranker(
  name: HostedRerankerName,
  options: HostedRerankerOptions = {},
): Reranker {
  if (!RERANKER_NAMES.includes(name)) {
    throw new GroveIndexError("invalid_input", `There is no hosted reranker "${name}".`, {
      details: { known: RERANKER_NAMES },
    });
  }
  const id = name === "jev" || name === "voyage" ? SHORT_NAMES[name] : name;
  return rerankerOn(id, HOSTED_RERANKERS[id], options);
}

/** As `hostedReranker`, and takes the unoffered ones too. */
export function benchReranker(name: string, options: HostedRerankerOptions = {}): Reranker {
  return Object.hasOwn(UNOFFERED_RERANKERS, name)
    ? rerankerOn(name, UNOFFERED_RERANKERS[name as keyof typeof UNOFFERED_RERANKERS], options)
    : hostedReranker(name as HostedRerankerName, options);
}

function rerankerOn(
  id: string,
  info: HostedRerankerInfo,
  options: HostedRerankerOptions,
): Reranker {
  const route = id.slice(0, id.indexOf("/")) as RerankerRoute;
  const model = id.slice(route.length + 1);
  const retention = options.retention ?? "zero";
  if (retention !== "zero" && retention !== "provider-terms") {
    throw new GroveIndexError("invalid_input", 'retention must be "zero" or "provider-terms"');
  }
  if (retention === "zero" && !info.zeroRetention) {
    throw new GroveIndexError(
      "invalid_input",
      `${model} cannot be asked for zero retention on the ${route} route; give retention: "provider-terms"`,
      { details: { option: "retention", reranker: id }, hint: 'retention: "provider-terms"' },
    );
  }
  if (route === "cloudflare" && options.baseUrl !== undefined) {
    throw new GroveIndexError("invalid_input", "cloudflare requires its fixed API endpoint");
  }
  const keyEnv = options.keyEnv ?? KEY_ENV[route];
  const apiKey = (options.env ?? process.env)[keyEnv];
  if (!apiKey) {
    throw new GroveIndexError(
      "credential_missing",
      `the environment variable ${keyEnv} is not set`,
      { details: { keyEnv }, hint: `set ${keyEnv} to the ${route} key` },
    );
  }
  const timeoutMs = options.timeoutMs ?? 5000;
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  const call: Call = {
    ...info,
    model,
    apiKey,
    retention,
    timeoutMs,
    // A cancelled search stops its request, which would be billed.
    fetch: readFetch(options.fetch),
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(route === "cloudflare" && { cloudflare: cloudflareGateway(options) }),
    report: (count, { promptTokens, usd }) =>
      options.onUsage?.({
        model,
        count,
        ...(finite(promptTokens) && { promptTokens }),
        ...(finite(usd) && { usd }),
      }),
  };
  const score = (query: string, texts: string[]) =>
    withDeadline({ deadlineMs: timeoutMs }, () => ROUTE_SCORES[route](call, query, texts));
  return Object.assign(score, { documents: 20, passages: 4, hosted: { id } });
}
