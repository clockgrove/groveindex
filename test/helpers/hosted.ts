import { hostedEmbedder } from "../../src/hosted/embedder.ts";
import type { RouteClient, RouteFactory } from "../../src/hosted/route.ts";
import type { Source } from "../../src/source.ts";

export const HOSTED_KEY_VARIABLE = "GROVEINDEX_CONTRACT_HOSTED_KEY";
export const HOSTED_KEY = "hosted-secret-value-7731";

/** A 1x1 PNG. */
export const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

export interface Sent {
  kind: string;
  /** The text, or `bytes:<n>` for media. */
  item: string;
}

/** A route factory that records everything sent to the service and the key it was built with. */
export function scriptedRoute() {
  const sent: Sent[] = [];
  const keys: string[] = [];
  const factory: RouteFactory = (ctx) => {
    keys.push(ctx.key);
    const client: RouteClient = {
      async embed(kind, items) {
        return items.map((item) => {
          const text = typeof item === "string" ? item : `bytes:${item.length}`;
          sent.push({ kind, item: text });
          const v = new Array<number>(ctx.dimension).fill(0);
          v[text.length % ctx.dimension] = 1;
          return v;
        });
      },
    };
    return client;
  };
  return {
    sent,
    keys,
    factory,
    texts: () => sent.filter((s) => s.kind === "text").map((s) => s.item),
  };
}

/** A hosted multimodal space with a published per-token and per-image price, reading its key from the environment. */
export function hostedSpace(factory: RouteFactory) {
  process.env[HOSTED_KEY_VARIABLE] = HOSTED_KEY;
  return hostedEmbedder(
    {
      route: "bedrock",
      retention: "provider-terms",
      vendor: "amazon",
      model: "amazon.nova-2-multimodal-embeddings-v1:0",
      region: "us-east-1",
      key: { keyEnv: HOSTED_KEY_VARIABLE },
      countTokens: (t) => t.split(/\s+/).length,
    },
    { factory },
  );
}

/** Two documents with text, one of them with an image view. */
export const hostedSource: Source = {
  async list() {
    return [
      {
        id: "lantern",
        uri: "doc://lantern",
        path: "lantern.png",
        version: "1",
        text: "a red lantern on a porch",
        fields: {},
      },
      {
        id: "bridge",
        uri: "doc://bridge",
        path: "bridge.txt",
        version: "1",
        text: "an old stone bridge",
        fields: {},
      },
    ];
  },
  async load(doc) {
    return {
      bytes: PNG,
      views: doc.id === "lantern" ? [{ view: "", image: PNG }] : [],
    };
  },
};
