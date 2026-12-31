import type { EmbedderInput } from "../embedder.ts";
import type { HostedDescriptor } from "../hosted/embedder.ts";
import type { PriceRow } from "../hosted/prices.ts";
import type { MediaKind } from "../source.ts";
import type { Fields } from "../store.ts";

/** Which embedder built the vectors. */
export interface EmbedderIdentity {
  id: string;
  revision: string;
  dimension: number;
  paid: boolean;
}

/** One vector space of an index: its embedder and what it takes in. */
export type SpaceDescription = EmbedderIdentity & {
  inputs: EmbedderInput[];
  /** Present when a hosted space embeds a search's words with a local copy of its model. */
  localQueries?: true;
  /** A hosted space's route, model, key variable name (never the key) and published prices. */
  hosted?: HostedDescriptor & { prices: Pick<PriceRow, "input" | "unit" | "usd" | "source">[] };
};

/**
 * What an index is: its backend, collection, embedder (the first space, which takes images and
 * text), every space, the media it ranks, its transcriber if any, and declared fields.
 */
export interface IndexDescription {
  embedWords?: boolean;
  /** Remove known secret formats from incoming text and query words. */
  removeSecrets?: boolean;
  /** Accept source removal counts in sync content. Older servers reject this field. */
  acceptsSecretCounts?: boolean;
  backend: string;
  collection: string;
  embedder: EmbedderIdentity;
  spaces: SpaceDescription[];
  media: MediaKind[];
  transcriber?: {
    id: string;
    revision: string;
    paid?: true;
    leavesMachine?: true;
    language?: string;
  };
  fields: Fields;
  /** Converter ids the collection's settings name; a hosted converter runs only when named here or in the call. */
  convertWith?: string[];
  /** From a server that takes media in parts: the most bytes one part may have. */
  partLimit?: number;
}
