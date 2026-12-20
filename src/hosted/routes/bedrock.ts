import { GroveIndexError } from "../../errors.ts";
import { audioFormat, imageMime, videoFormat } from "../media.ts";
import {
  HttpStatusError,
  type HostedInput,
  type RouteClient,
  type RouteContext,
} from "../route.ts";

const SDK = "@aws-sdk/client-bedrock-runtime";
const INI = "@aws-sdk/credential-provider-ini";
const PINNED: Record<string, string> = { [SDK]: `${SDK}@3.1194.0`, [INI]: `${INI}@3.974.2` };

type Body = Record<string, unknown>;
type Shape = (kind: HostedInput, item: string | Uint8Array, dimension: number) => Body;

const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const refuse = (model: string, kind: HostedInput): never => {
  throw new GroveIndexError("invalid_input", `${model} does not take ${kind}`);
};

function titanText(model: string): Shape {
  return (kind, item, dimension) => {
    if (kind !== "text") return refuse(model, kind);
    return { inputText: item, dimensions: dimension, normalize: true };
  };
}

function titanImage(model: string): Shape {
  return (kind, item, dimension) => {
    const embeddingConfig = { outputEmbeddingLength: dimension };
    if (kind === "text") return { inputText: item, embeddingConfig };
    if (kind === "image") {
      imageMime(item as Uint8Array);
      return { inputImage: base64(item as Uint8Array), embeddingConfig };
    }
    return refuse(model, kind);
  };
}

function nova(model: string): Shape {
  return (kind, item, dimension) => {
    const single = (part: Body): Body => ({
      schemaVersion: "nova-multimodal-embed-v1",
      taskType: "SINGLE_EMBEDDING",
      singleEmbeddingParams: {
        embeddingPurpose: "GENERIC_INDEX",
        embeddingDimension: dimension,
        ...part,
      },
    });
    const bytes = item as Uint8Array;
    switch (kind) {
      case "text":
        return single({ text: { truncationMode: "END", value: item } });
      case "image":
      case "document":
        return single({
          image: {
            format: imageMime(bytes).slice("image/".length),
            detailLevel: kind === "image" ? "STANDARD_IMAGE" : "DOCUMENT_IMAGE",
            source: { bytes: base64(bytes) },
          },
        });
      case "audio":
        return single({ audio: { format: audioFormat(bytes), source: { bytes: base64(bytes) } } });
      case "video":
        return single({
          video: {
            format: videoFormat(bytes),
            embeddingMode: "AUDIO_VIDEO_COMBINED",
            source: { bytes: base64(bytes) },
          },
        });
    }
    return refuse(model, kind);
  };
}

function shapeOf(model: string): Shape | undefined {
  switch (model) {
    case "amazon.titan-embed-text-v2:0":
      return titanText(model);
    case "amazon.titan-embed-image-v1":
      return titanImage(model);
    case "amazon.nova-2-multimodal-embeddings-v1:0":
      return nova(model);
  }
  return undefined;
}

function vectorOf(model: string, json: unknown): number[] {
  const r = json as { embedding?: unknown; embeddings?: { embedding?: unknown }[] };
  const found = Array.isArray(r.embedding)
    ? r.embedding
    : r.embeddings?.length === 1
      ? r.embeddings[0]?.embedding
      : undefined;
  if (!Array.isArray(found)) {
    throw new GroveIndexError("remote_failed", `${model} returned no single embedding`);
  }
  return found as number[];
}

interface SdkError {
  name?: string;
  $metadata?: { httpStatusCode?: number };
  $response?: { headers?: Record<string, string> };
}

const rejecting = (what: string) => async () => {
  throw new GroveIndexError("credential_missing", `${what} is not given for the bedrock route`);
};

async function load<T>(specifier: string): Promise<T> {
  const pinned = PINNED[specifier] ?? specifier;
  try {
    return (await import(specifier)) as T;
  } catch (cause) {
    throw new GroveIndexError(
      "invalid_input",
      `the bedrock route needs ${pinned}: ${cause instanceof Error ? cause.message : String(cause)}`,
      {
        hint: `install ${pinned}`,
        cause,
      },
    );
  }
}

/**
 * Amazon Bedrock through `@aws-sdk/client-bedrock-runtime`, one `InvokeModel` per input. Every
 * setting the SDK would otherwise read from AWS_* variables or the default profile is given, and the
 * credential comes only from the caller's source: an API key as a bearer token, or a named profile.
 */
export const bedrock = (ctx: RouteContext): RouteClient => {
  if (ctx.region === undefined || ctx.region === "") {
    throw new GroveIndexError("invalid_input", "the bedrock route needs a region");
  }
  const region = ctx.region;
  const shape = shapeOf(ctx.model);
  if (shape === undefined) {
    throw new GroveIndexError("invalid_input", `${ctx.model} has no bedrock request shape`);
  }
  let built:
    | Promise<{
        send: (command: unknown) => Promise<{ body: Uint8Array }>;
        Command: new (input: unknown) => unknown;
      }>
    | undefined;
  const build = async () => {
    const sdk = await load<typeof import("@aws-sdk/client-bedrock-runtime")>(SDK);
    const auth =
      ctx.profile === undefined
        ? {
            token: { token: ctx.key },
            authSchemePreference: ["httpBearerAuth"],
            credentials: rejecting("a signing credential"),
          }
        : {
            credentials: (
              await load<typeof import("@aws-sdk/credential-provider-ini")>(INI)
            ).fromIni({ profile: ctx.profile }),
            authSchemePreference: ["sigv4"],
            token: rejecting("a bearer token"),
          };
    const client = new sdk.BedrockRuntimeClient({
      region,
      endpoint: ctx.baseURL,
      maxAttempts: 3,
      retryMode: "standard",
      defaultsMode: "standard",
      useFipsEndpoint: false,
      useDualstackEndpoint: false,
      credentialDefaultProvider: () => rejecting("a default credential chain"),
      ...auth,
      ...(ctx.requestHandler === undefined ? {} : { requestHandler: ctx.requestHandler }),
    } as never);
    return {
      send: (command: unknown) => client.send(command as never) as Promise<{ body: Uint8Array }>,
      Command: sdk.InvokeModelCommand as never,
    };
  };
  return {
    async embed(kind, items) {
      if (items.length !== 1) {
        throw new GroveIndexError("invalid_input", "bedrock embeds one input per request");
      }
      const body = shape(kind, items[0] as string | Uint8Array, ctx.dimension);
      built ??= build();
      const { send, Command } = await built;
      try {
        const out = await send(
          new Command({
            modelId: ctx.model,
            contentType: "application/json",
            accept: "application/json",
            body: JSON.stringify(body),
          }),
        );
        return [vectorOf(ctx.model, JSON.parse(Buffer.from(out.body).toString("utf8")))];
      } catch (e) {
        const err = e as SdkError;
        if (err.$metadata?.httpStatusCode === 429 || err.name === "ThrottlingException") {
          throw new HttpStatusError(429, err.$response?.headers ?? {});
        }
        throw e;
      }
    },
  };
};
