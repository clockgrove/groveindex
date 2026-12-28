import type { EmbedderInput } from "./embedder.ts";
import type { MixList } from "./mix.ts";

/** Vector rankings in fusion order and the share each uses in a words query. */
export const vectorShares = {
  image: "pictures",
  audio: "sound",
  video: "pictures",
  text: "text",
} as const satisfies Record<EmbedderInput, MixList["kind"]>;

export const rankedInputs = Object.keys(vectorShares) as EmbedderInput[];
export const signalOrder = [
  ...rankedInputs.map((input) => `words-${input}` as const),
  "words-fulltext",
  "example",
] as const;
