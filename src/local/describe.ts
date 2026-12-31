/** What an index is: its spaces, media, transcriber and fields. */
import type {
  EmbedderIdentity,
  IndexDescription,
  SpaceDescription,
} from "../contract/description.ts";
import { type Embedder, hostedOf, indexedInputs } from "../embedder.ts";
import { pricesFor } from "../hosted/prices.ts";
import type { IndexState } from "./state.ts";

export function identity(index: IndexState, e: Embedder = index.o.embedder): EmbedderIdentity {
  return { id: e.id, revision: e.revision, dimension: e.dimension, paid: e.paid === true };
}

export async function readDescribe(index: IndexState): Promise<IndexDescription> {
  const spaces: SpaceDescription[] = index.spaces.map((e) => {
    const hosted = hostedOf(e);
    return {
      ...identity(index, e),
      inputs: [...indexedInputs(e, index.spaces)],
      ...(e.localQueries === true && { localQueries: true as const }),
      ...(hosted && {
        hosted: {
          ...hosted,
          prices: pricesFor(hosted.route, hosted.vendor, hosted.model).map(
            ({ input, unit, usd, source }) => ({ input, unit, usd, source }),
          ),
        },
      }),
    };
  });
  const t = index.o.transcriber;
  const media: IndexDescription["media"] = [];
  if (spaces.some((x) => x.inputs.includes("image"))) media.push("image");
  if (spaces.some((x) => x.inputs.includes("audio")) || t !== undefined) media.push("audio");
  if (spaces.some((x) => x.inputs.includes("video"))) media.push("video");
  media.push("text");
  return {
    backend: "local",
    ...(index.o.removeSecrets && { removeSecrets: true, acceptsSecretCounts: true }),
    collection: index.collection,
    embedder: identity(index),
    spaces,
    media,
    ...(t && {
      transcriber: {
        id: t.id,
        revision: t.revision,
        ...(t.paid === true && { paid: true as const }),
        ...(t.leavesMachine === true && { leavesMachine: true as const }),
        ...(index.language !== undefined && { language: index.language }),
      },
    }),
    fields: { ...index.o.fields },
    ...(index.o.convertWith !== undefined &&
      index.o.convertWith.length > 0 && { convertWith: [...index.o.convertWith] }),
  };
}
