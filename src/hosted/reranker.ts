import type * as Ai from "ai";
import { readFetch } from "../deadline.ts";
import { GroveIndexError } from "../errors.ts";
import type { Reranker } from "../rerank.ts";
import { loadPeer } from "./peer.ts";
import type { Retention } from "./route.ts";

/** The rerankers served through Vercel AI Gateway, by the name a setting gives. */
export const HOSTED_RERANKERS = {
  jev: { model: "typesafe-ai/jev-1.16.0", kind: "decision", zeroRetention: true },
  voyage: { model: "voyage/rerank-3", kind: "reranking", zeroRetention: false },
} as const;

export type HostedRerankerName = keyof typeof HOSTED_RERANKERS;

export interface HostedRerankerOptions {
  /** The environment variable holding the Vercel AI Gateway key; `AI_GATEWAY_API_KEY` when absent. */
  keyEnv?: string;
  /** `"zero"` (default) asks for zero data retention. Voyage offers none there and needs `"provider-terms"`. */
  retention?: Retention;
  /** How long to wait for the scores, in milliseconds; 5,000 when absent. */
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Called after each request with the dollars the gateway reported, if it did. */
  onUsage?: (usage: { model: string; count: number; usd?: number }) => void;
}

/** A reranker on Vercel AI Gateway: each words search sends it the query and the leading documents' passages. */
export function hostedReranker(
  name: HostedRerankerName,
  options: HostedRerankerOptions = {},
): Reranker {
  if (!Object.hasOwn(HOSTED_RERANKERS, name)) {
    throw new GroveIndexError("invalid_input", `There is no hosted reranker "${name}".`, {
      details: { known: Object.keys(HOSTED_RERANKERS) },
    });
  }
  const { model, kind, zeroRetention } = HOSTED_RERANKERS[name];
  const retention = options.retention ?? "zero";
  if (retention !== "zero" && retention !== "provider-terms") {
    throw new GroveIndexError("invalid_input", 'retention must be "zero" or "provider-terms"');
  }
  if (retention === "zero" && !zeroRetention) {
    throw new GroveIndexError(
      "invalid_input",
      `${model} has no zero-retention host on the gateway; give retention: "provider-terms"`,
      { details: { option: "retention", reranker: name }, hint: 'retention: "provider-terms"' },
    );
  }
  const keyEnv = options.keyEnv ?? "AI_GATEWAY_API_KEY";
  const apiKey = (options.env ?? process.env)[keyEnv];
  if (!apiKey) {
    throw new GroveIndexError(
      "credential_missing",
      `the environment variable ${keyEnv} is not set`,
      { details: { keyEnv }, hint: `set ${keyEnv} to the Vercel AI Gateway key` },
    );
  }
  const score = async (query: string, texts: string[]): Promise<number[]> => {
    const { createGateway } = await loadPeer<typeof import("@ai-sdk/gateway")>("@ai-sdk/gateway");
    const { rerank, experimental_decide: decide } = await loadPeer<typeof Ai>("ai");
    const provider = createGateway({
      apiKey,
      // The SDK's own default otherwise: the embeddings route's older address has no decision models.
      ...(options.baseUrl !== undefined && { baseURL: options.baseUrl }),
      // A cancelled search stops its request, which would be billed.
      fetch: readFetch(options.fetch),
    });
    const shared = {
      maxRetries: 1,
      abortSignal: AbortSignal.timeout(options.timeoutMs ?? 5000),
      providerOptions: {
        gateway: {
          ...(retention === "zero" && { zeroDataRetention: true }),
          disallowPromptTraining: true,
        },
      },
    };
    const report = (metadata: Record<string, unknown> | undefined) => {
      const cost = (metadata?.gateway as { cost?: unknown } | undefined)?.cost;
      const usd = typeof cost === "string" && cost.trim() !== "" ? Number(cost) : cost;
      options.onUsage?.({
        model,
        count: texts.length,
        ...(typeof usd === "number" && Number.isFinite(usd) && { usd }),
      });
    };
    if (kind === "reranking") {
      const result = await rerank({
        model: provider.rerankingModel(model),
        query,
        documents: texts,
        ...shared,
      });
      report(result.providerMetadata);
      const scores = new Array<number>(texts.length).fill(Number.NaN);
      for (const { originalIndex, score } of result.ranking) scores[originalIndex] = score;
      return scores;
    }
    const result = await decide({
      model: provider.decisionModel(model),
      state: { query, passages: texts },
      questions: Object.fromEntries(
        texts.map((_, i) => [
          `p${i}`,
          {
            type: "boolean" as const,
            instructions: `Does passages[${i}] contain the answer to the query?`,
          },
        ]),
      ),
      ...shared,
    });
    report(result.providerMetadata);
    return texts.map((_, i) => {
      const answer = result.answers[`p${i}`];
      return answer?.type === "boolean" ? answer.probability : Number.NaN;
    });
  };
  return Object.assign(score, { documents: 20, passages: 4, hosted: { id: `gateway/${model}` } });
}
