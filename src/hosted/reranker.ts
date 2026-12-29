import type * as Ai from "ai";
import { readFetch, withDeadline } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import { type Reranker, rerankerOf } from "../rerank.ts";
import { ROUTES } from "./catalog.ts";
import { loadPeer, type PeerName } from "./peer.ts";
import { cloudflareIds, HttpStatusError, type Retention } from "./route.ts";
import { openrouterClient } from "./routes/openrouter.ts";
import { realSleep, waitMs } from "./routes/retry.ts";

interface HostedRerankerInfo {
  /** A decision model answers one yes-or-no question per passage; a reranking model scores them itself. */
  kind: "decision" | "reranking";
  /** Whether a request can ask the route to keep nothing. */
  zeroRetention: boolean;
  /** The OpenRouter provider slug a request is pinned to. */
  provider?: string;
  /** The most tokens one request may hold, where the passages of a search can be more: they then go in several. */
  contextTokens?: number;
}

/** The hosted rerankers with known settings, by `<route>/<vendor>/<model>`. Any other reranking model can be named too. */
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
  // Cloudflare lists zero retention for Jev, but a request to a catalog model cannot ask for it.
  "cloudflare/typesafe/jev": { kind: "decision", zeroRetention: false, contextTokens: 32_000 },
  "cloudflare/typesafe/jev-1.14.0": {
    kind: "decision",
    zeroRetention: false,
    contextTokens: 32_000,
  },
} as const satisfies Record<string, HostedRerankerInfo>;

const KEY_ENV = {
  gateway: "AI_GATEWAY_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  cloudflare: "CLOUDFLARE_API_TOKEN",
} as const;

type RerankerRoute = keyof typeof KEY_ENV;

export function rerankerKeyEnv(name: string): string | undefined {
  const route = name.split("/")[0]!;
  return Object.hasOwn(KEY_ENV, route) ? KEY_ENV[route as RerankerRoute] : undefined;
}

/** Any reranking model of a route, or a decision model in `HOSTED_RERANKERS`. */
export type HostedRerankerName =
  | `gateway/${string}/${string}`
  | `openrouter/${string}/${string}`
  | `cloudflare/@cf/${string}/${string}`
  | "cloudflare/typesafe/jev"
  | "cloudflare/typesafe/jev-1.14.0";

const NAME =
  /^(?:(gateway|openrouter)\/([^/\s]+\/[^/\s]+)|(cloudflare)\/(@cf\/[\w.-]+\/[\w.-]+|typesafe\/jev(?:-1\.14\.0)?))$/;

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
  /** Another address for the route. */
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
  fetch: typeof fetch;
  baseUrl?: string;
  cloudflare?: { accountId: string; gatewayId: string };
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

const RETRY_WAIT_MS = 200;

/** Asks a service that is busy, failing or out of reach once more, unless it wants a longer wait: a search is waiting. */
const askingTwice =
  (send: typeof fetch): typeof fetch =>
  async (input, init) => {
    const again = input instanceof Request ? input.clone() : input;
    let res: Response | undefined;
    try {
      res = await send(input, init);
    } catch (err) {
      // What fetch throws when the connection fails.
      if (!(err instanceof TypeError)) throw err;
    }
    if (res && res.status !== 429 && res.status < 500) return res;
    const wait = waitMs(res?.headers, RETRY_WAIT_MS);
    if (res && wait > RETRY_WAIT_MS) return res;
    await res?.body?.cancel();
    await realSleep(wait);
    return send(again, init);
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
    // `call.fetch` retries, sooner than the SDK does.
    maxRetries: 0,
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
    ...(call.provider !== undefined && { only: [call.provider], allowFallbacks: false }),
    ...(call.retention === "zero" && { zdr: true }),
  };
  // `call.fetch` retries; the SDK's own retries have no limit but time.
  const options = { retries: { strategy: "none" as const } };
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

/** The texts in as few runs as keep each request within `limit` tokens. A token is at least one byte. */
function batches(texts: string[], limit: number, request: (texts: string[]) => unknown) {
  const bytes = (some: string[]) => Buffer.byteLength(JSON.stringify(request(some)));
  const runs: string[][] = [];
  for (const text of texts) {
    const run = runs.at(-1);
    if (run && bytes([...run, text]) <= limit) run.push(text);
    else runs.push([text]);
  }
  return runs;
}

const cloudflare: Score = async (call, query, texts) => {
  const { accountId, gatewayId } = call.cloudflare!;
  const run = `${call.baseUrl ?? ROUTES.cloudflare.baseUrl}/accounts/${accountId}/ai/run`;
  const post = async <T>(url: string, body: unknown): Promise<T> => {
    const res = await call.fetch(url, {
      method: "POST",
      redirect: "error",
      headers: {
        Authorization: `Bearer ${call.apiKey}`,
        "Content-Type": "application/json",
        "cf-aig-gateway-id": gatewayId,
        ...(call.retention === "zero" && {
          "cf-aig-collect-log": "false",
          "cf-aig-skip-cache": "true",
        }),
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw await HttpStatusError.from(res);
    return ((await res.json()) as { result: T }).result;
  };
  if (call.kind === "decision") {
    const input = (some: string[]) => ({ model: call.model, input: decision(query, some) });
    const scores = await Promise.all(
      batches(texts, call.contextTokens ?? Number.POSITIVE_INFINITY, input).map(async (some) => {
        // A catalog model's own reply is the result of a run.
        const { result } = await post<{
          result?: { answers?: unknown; usage?: { input_tokens?: unknown } };
        }>(run, input(some));
        call.report(some.length, { promptTokens: result?.usage?.input_tokens });
        return probabilities(result?.answers, some.length);
      }),
    );
    return scores.flat();
  }
  const { response, meta } = await post<{
    response?: { id: number; score: number }[];
    meta?: { cost_metric_name_1?: unknown; cost_metric_value_1?: unknown };
  }>(`${run}/${call.model}`, {
    query,
    // Workers AI refuses a whole request for one blank text.
    contexts: texts.map((text) => ({ text: text.trim() ? text : "-" })),
    top_k: texts.length,
  });
  call.report(texts.length, {
    ...(meta?.cost_metric_name_1 === "input_tokens" && { promptTokens: meta.cost_metric_value_1 }),
  });
  return inGivenOrder(
    (response ?? []).map(({ id, score }) => ({ index: id, score })),
    texts.length,
  );
};

const ROUTE_SCORES: Record<RerankerRoute, Score> = { gateway, openrouter, cloudflare };

/** The packages each route asks its service with. */
const ROUTE_PEERS: Record<RerankerRoute, PeerName[]> = {
  gateway: ["@ai-sdk/gateway", "ai"],
  openrouter: ["@openrouter/sdk"],
  cloudflare: [],
};

/** A reranker on a hosted route: each words search sends it the query and the leading documents' passages. */
export function hostedReranker(
  name: HostedRerankerName,
  options: HostedRerankerOptions = {},
): Reranker {
  const match = NAME.exec(name);
  const named = match?.[1] ?? match?.[3];
  const model = match?.[2] ?? match?.[4];
  if (!model) {
    throw new GroveIndexError("invalid_input", `There is no hosted reranker "${name}".`, {
      hint: "Name one as gateway/<vendor>/<model>, openrouter/<vendor>/<model> or cloudflare/@cf/<vendor>/<model>.",
      details: { known: Object.keys(HOSTED_RERANKERS) },
    });
  }
  const route = named as RerankerRoute;
  const listed: Record<string, HostedRerankerInfo> = HOSTED_RERANKERS;
  const info: HostedRerankerInfo = Object.hasOwn(listed, name)
    ? listed[name]!
    : { kind: "reranking", zeroRetention: true };
  const retention = options.retention ?? "zero";
  if (retention !== "zero" && retention !== "provider-terms") {
    throw new GroveIndexError("invalid_input", 'retention must be "zero" or "provider-terms"');
  }
  if (retention === "zero" && !info.zeroRetention) {
    throw new GroveIndexError(
      "invalid_input",
      `${model} cannot be asked for zero retention on the ${route} route; give retention: "provider-terms"`,
      { details: { option: "retention", reranker: name }, hint: 'retention: "provider-terms"' },
    );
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
  const cloudflareGateway =
    route === "cloudflare" ? cloudflareIds(options, options.env ?? process.env) : undefined;
  const timeoutMs = options.timeoutMs ?? 5000;
  const finite = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value);
  const call: Call = {
    ...info,
    model,
    apiKey,
    retention,
    // A cancelled search stops its request, which would be billed.
    fetch: askingTwice(readFetch(options.fetch)),
    ...(options.baseUrl !== undefined && { baseUrl: options.baseUrl }),
    ...(cloudflareGateway && { cloudflare: cloudflareGateway }),
    report: (count, { promptTokens, usd }) =>
      options.onUsage?.({
        model,
        count,
        ...(finite(promptTokens) && { promptTokens }),
        ...(finite(usd) && { usd }),
      }),
  };
  const score = async (query: string, texts: string[]) => {
    // The limit is the service's: a first load from a slow disk can take longer than that.
    for (const peer of ROUTE_PEERS[route]) await loadPeer(peer);
    return withDeadline({ deadlineMs: timeoutMs }, () =>
      // Voyage refuses a whole request for one empty text, which is what a picture has.
      ROUTE_SCORES[route](
        call,
        query,
        texts.map((text) => text || " "),
      ),
    );
  };
  return rerankerOf(score, { documents: 20, passages: 4, headings: true, hosted: { id: name } });
}
