import { BlockList, isIP } from "node:net";
import { readOptions } from "./deadline.ts";
import { type Embedder, normalize } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { loadPeer } from "./hosted/peer.ts";
import type { PassageModel } from "./passages.ts";
import { sha256Hex } from "./source.ts";

export interface LocalTextOptions {
  /** OpenAI-compatible base, including any path such as /v1. */
  baseUrl: string;
  model: string;
  /** Name of the environment variable containing the bearer token. */
  keyEnv?: string;
  /** When omitted, measure the dimension with one fixed input. */
  dimension?: number;
  /** Allow sending text to an address outside localhost and private IP ranges. */
  allowPublic?: boolean;
}

const localIPs = new BlockList();
localIPs.addSubnet("127.0.0.0", 8);
localIPs.addSubnet("10.0.0.0", 8);
localIPs.addSubnet("172.16.0.0", 12);
localIPs.addSubnet("192.168.0.0", 16);
localIPs.addAddress("::1", "ipv6");
localIPs.addSubnet("fc00::", 7, "ipv6");

function destination(baseUrl: string, allowPublic: boolean) {
  const url = URL.parse(baseUrl);
  if (
    !url ||
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.href.includes("?") ||
    url.href.includes("#")
  ) {
    throw new GroveIndexError(
      "invalid_input",
      "Use an HTTP(S) text endpoint without credentials, query or fragment.",
    );
  }
  const ip = url.hostname.replace(/^\[|\]$/g, "");
  const local =
    ip === "localhost" || (isIP(ip) !== 0 && localIPs.check(ip, isIP(ip) === 6 ? "ipv6" : "ipv4"));
  if (!local && !allowPublic) {
    throw new GroveIndexError(
      "invalid_input",
      `Sending text to ${url.host} requires explicit permission.`,
      {
        hint: "Use localhost or a private IP, or set allowPublic (--allow-public-text) to send text outside your network.",
      },
    );
  }
  return { base: url.href.replace(/\/+$/, ""), host: url.host, local };
}

export const localPassageModel: PassageModel = {
  window: 512,
  count: (text) => Buffer.byteLength(text),
  measure: "bytes",
};
const batchSize = 32;

/** A passage space backed by the user's OpenAI-compatible embeddings server. */
export async function localTextEmbedder({
  baseUrl,
  model,
  keyEnv,
  dimension,
  allowPublic = false,
}: LocalTextOptions): Promise<
  Embedder & { localEndpoint: { host: string; model: string; local: boolean } }
> {
  const { base, host, local } = destination(baseUrl, allowPublic);
  if (!model?.trim()) throw new GroveIndexError("invalid_input", "Name the text endpoint model.");
  if (dimension !== undefined && (!Number.isSafeInteger(dimension) || dimension < 1)) {
    throw new GroveIndexError("invalid_input", "The text dimension must be a positive integer.");
  }
  const key = keyEnv === undefined ? undefined : process.env[keyEnv];
  if (keyEnv !== undefined && !key?.trim()) {
    throw new GroveIndexError("credential_missing", `The text endpoint needs a key in ${keyEnv}.`, {
      details: { keyEnv },
    });
  }
  const { createOpenAI } = await loadPeer<typeof import("@ai-sdk/openai")>("@ai-sdk/openai");
  const endpoint = createOpenAI({
    baseURL: base,
    // An omitted key would make the SDK look up OPENAI_API_KEY.
    apiKey: key ?? "unused",
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (!key) headers.delete("authorization");
      return fetch(input, { ...init, headers, redirect: "error" });
    },
  }).embedding(model);

  async function batch(values: string[]): Promise<Float32Array[]> {
    let result: Awaited<ReturnType<typeof endpoint.doEmbed>>;
    const { signal } = readOptions();
    const timeout = AbortSignal.timeout(30_000);
    try {
      result = await endpoint.doEmbed({
        values,
        abortSignal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      // Provider errors can contain authorization headers, input text and response bodies.
      throw new GroveIndexError("unavailable", `Text endpoint ${host} is unavailable.`, {
        hint: "Check the server, base URL, model and key.",
      });
    }
    const invalid = () => new GroveIndexError("remote_failed", `Invalid embeddings from ${host}.`);
    if (result.embeddings.length !== values.length) throw invalid();
    // The SDK validates embeddings but preserves wire order and drops the indices.
    const body = result.response?.body as { data: { index?: number }[] } | undefined;
    const ordered: Float32Array[] = [];
    for (const [position, embedding] of result.embeddings.entries()) {
      const index = body?.data[position]?.index;
      if (
        index === undefined ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= values.length ||
        ordered[index]
      ) {
        throw invalid();
      }
      if (dimension !== undefined && embedding.length !== dimension) {
        throw new GroveIndexError(
          "embedder_changed",
          `${host} returned ${embedding.length} dimensions, expected ${dimension}.`,
          {
            details: { expected: dimension, got: embedding.length },
          },
        );
      }
      const vector = Float32Array.from(embedding);
      if (!vector.every(Number.isFinite) || !vector.some((x) => x !== 0)) throw invalid();
      ordered[index] = normalize(vector);
    }
    return ordered;
  }

  if (dimension === undefined) dimension = (await batch(["dimension probe"]))[0]!.length;
  const revision = sha256Hex(JSON.stringify([base, model, dimension, localPassageModel.window]));
  return {
    id: "local-endpoint",
    revision,
    dimension,
    localEndpoint: { host, model, local },
    passageModel: { ...localPassageModel },
    async embedTexts(texts) {
      const vectors: Float32Array[] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        vectors.push(...(await batch(texts.slice(i, i + batchSize))));
      }
      return vectors;
    },
  };
}
