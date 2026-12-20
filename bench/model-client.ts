/**
 * The bench's paid steps (card texts, relevance judgements) through the AI SDK's gateway. The key
 * comes from the environment, never from a file; nothing here imports a consumer.
 */
import { createGateway, experimental_decide, generateText, Output } from "ai";
import { z } from "zod";
import { isPng, type VisionProvider } from "./card-text.ts";
import type { JudgeRequest, RelevanceJudge } from "./relevance.ts";

export const KEY_ENV = "AI_GATEWAY_API_KEY";
export const BASE_URL_ENV = "AI_GATEWAY_BASE_URL";

export interface ModelClientOptions {
  /** Overrides the key read from the environment. */
  apiKey?: string;
  /** Overrides the endpoint read from the environment; without either, the SDK's fixed endpoint. */
  baseURL?: string;
}

const mediaTypeOf = (bytes: Uint8Array) =>
  isPng(bytes) ? "image/png" : "application/octet-stream";

function endpointOf(options: ModelClientOptions): string | undefined {
  const url = options.baseURL ?? process.env[BASE_URL_ENV];
  return url === undefined || url === "" ? undefined : url;
}

/** The line a run prints before its first call: the endpoint's host and the key's variable, never the key. */
export function endpointLine(options: ModelClientOptions = {}, keyEnv: string = KEY_ENV): string {
  const url = endpointOf(options);
  return `gateway endpoint: ${url !== undefined ? new URL(url).host : "the fixed endpoint"} (key from ${keyEnv})`;
}

/** A call cap as a command line gives it: a negative or non-numeric one is refused. */
export function parseCap(cap: string): number {
  if (!/^\d+$/.test(cap)) throw new Error(`--max-calls must be a non-negative integer, not ${cap}`);
  return Number(cap);
}

function gatewayFor(apiKey: string, options: ModelClientOptions) {
  const baseURL = endpointOf(options);
  return createGateway({ apiKey, ...(baseURL !== undefined && { baseURL }) });
}

/** A vision model that writes card texts. Refuses before any request when there is no key. */
export async function gatewayVision(
  model: string,
  options: ModelClientOptions = {},
): Promise<VisionProvider> {
  const apiKey = options.apiKey ?? process.env[KEY_ENV];
  // The key is passed explicitly so the SDK never reads its own default variable.
  if (apiKey === undefined || apiKey === "")
    throw new Error(`the card-text writer needs a key in ${KEY_ENV}`);
  const gateway = gatewayFor(apiKey, options);
  return {
    async describe(image, prompt) {
      const result = await generateText({
        model: gateway(model),
        // One request per call: an SDK retry would resend a paid call.
        maxRetries: 0,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: prompt },
              { type: "file", data: image, mediaType: mediaTypeOf(image) },
            ],
          },
        ],
      });
      return {
        text: result.text.trim(),
        model,
        route: "ai-gateway",
        requestId: result.response.id,
      };
    },
  };
}

const answer = z.object({ probability: z.number().min(0).max(1) });

function instructionsOf(q: JudgeRequest["question"]): string {
  return (
    `${q.instructions}\nAnswer with probability, from 0 to 1, that this holds.` +
    `${q.whenTrue !== undefined ? ` True means: ${q.whenTrue}.` : ""}` +
    `${q.whenFalse !== undefined ? ` False means: ${q.whenFalse}.` : ""}`
  );
}

/** Any vision model the gateway serves, asked the relevance question through structured output. */
export function structuredJudge(
  model: string,
  options: ModelClientOptions & { keyEnv?: string } = {},
): RelevanceJudge {
  const keyEnv = options.keyEnv ?? KEY_ENV;
  const apiKey = options.apiKey ?? process.env[keyEnv];
  if (apiKey === undefined || apiKey === "")
    throw new Error(`the relevance judge needs a key in ${keyEnv}`);
  const gateway = gatewayFor(apiKey, options);
  return {
    async judge(r) {
      const result = await generateText({
        model: gateway(model),
        maxRetries: 0,
        output: Output.object({ schema: answer }),
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: `${r.prompt}\n\n${instructionsOf(r.question)}` },
              { type: "file", data: r.image, mediaType: mediaTypeOf(r.image) },
            ],
          },
        ],
      });
      const probability = (result.output as { probability?: unknown } | undefined)?.probability;
      if (typeof probability !== "number" || !Number.isFinite(probability))
        throw new Error("the relevance judge did not answer with a probability");
      const id = result.response.id;
      return {
        probability,
        model,
        route: "ai-gateway",
        ...(typeof id === "string" && id !== "" && { requestId: id }),
      };
    },
  };
}

/** The gateway decision model `--judge decision` asks by default. */
export const DECISION_JUDGE_MODEL = "perplexity/pplx-decider-v1.2";

/**
 * The gateway's decision models, asked the relevance question as one boolean-typed question with
 * the image. The committed judgements come from the structured judge: the decision models did not
 * pass the spot-check on this library's small sprites (docs/bench.md). Refuses before any request
 * when there is no key.
 */
export function gatewayJudge(
  model: string,
  options: ModelClientOptions & { keyEnv?: string } = {},
): RelevanceJudge {
  const keyEnv = options.keyEnv ?? KEY_ENV;
  const apiKey = options.apiKey ?? process.env[keyEnv];
  if (apiKey === undefined || apiKey === "")
    throw new Error(`the relevance judge needs a key in ${keyEnv}`);
  const gateway = gatewayFor(apiKey, options);
  return {
    async judge(r) {
      const q = r.question;
      const result = await experimental_decide({
        model: gateway.decisionModel(model),
        state: [
          { type: "text", text: r.prompt },
          { type: "file", mediaType: mediaTypeOf(r.image), data: r.image },
        ],
        questions: {
          answer: {
            type: "boolean",
            instructions: q.instructions,
            criteria: {
              ...(q.whenTrue !== undefined && { true: q.whenTrue }),
              ...(q.whenFalse !== undefined && { false: q.whenFalse }),
            },
          },
        },
        maxRetries: 0,
      });
      const raw = result.answers.answer as { type?: unknown; probability?: unknown } | undefined;
      const probability = raw?.probability;
      if (
        raw?.type !== "boolean" ||
        typeof probability !== "number" ||
        !Number.isFinite(probability)
      )
        throw new Error("the relevance judge did not answer with a probability");
      const id = result.response?.id;
      return {
        probability,
        model,
        route: "ai-gateway",
        ...(typeof id === "string" && id !== "" && { requestId: id }),
      };
    },
  };
}
