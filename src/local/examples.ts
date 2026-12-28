/** The vectors an example ranks by. */
import { textImage, missingMedia } from "../text-image.ts";
import { checkDeadline, type ReadOptions, withDeadline } from "../deadline.ts";
import type { Example, SpaceLeftOut } from "../contract/find.ts";
import { fromBase64 } from "../portable.ts";
import { type Embedder, inputsOf } from "../embedder.ts";
import { GroveIndexError } from "../errors.ts";
import { type ExampleVector, storedVector } from "../find.ts";
import { recordQueryTerms } from "../indexer.ts";
import { sha256Hex } from "../source.ts";
import type { FilterTerm } from "../store.ts";
import { embedExample } from "../query-words.ts";
import { type IndexState, invalid } from "./state.ts";
import { storeTerms } from "./terms.ts";

function spaceNamed(index: IndexState, name: string | undefined): Embedder {
  const space = name === undefined ? index.o.embedder : index.spaces.find((e) => e.id === name);
  if (space === undefined) {
    throw invalid(`This index has no space "${name}".`, {
      space: name,
      spaces: index.spaces.map((e) => e.id),
    });
  }
  return space;
}

/** The vector of an example in one space, or null when the space has none for it. */
async function vectorIn(
  index: IndexState,
  ex: Example,
  space: Embedder,
  embedQuery = false,
  filter: FilterTerm[] = [],
): Promise<Float32Array | null> {
  if ("vector" in ex) {
    const v = ex.vector;
    if (
      !Array.isArray(v) ||
      v.length !== space.dimension ||
      !v.every((x) => typeof x === "number" && Number.isFinite(x))
    ) {
      throw invalid(`A vector example needs ${space.dimension} finite numbers in ${space.id}.`, {
        space: space.id,
        dimension: space.dimension,
      });
    }
    return Float32Array.from(v);
  }
  if ("image" in ex || "audio" in ex) {
    if (textImage()) throw missingMedia();
    const modality = "image" in ex ? "image" : "audio";
    if (!inputsOf(space).includes(modality)) return null;
    const bytes = fromBase64("image" in ex ? ex.image : ex.audio);
    if (space.paid === true && !embedQuery) {
      checkDeadline();
      const found = await index.store.query({
        filter: [
          { field: "tree", op: "=", value: index.collection },
          ...filter,
          { field: "sha256", op: "=", value: sha256Hex(bytes) },
        ],
        kinds: [modality],
        vectors: true,
        limit: 1000,
      });
      return storedVector(found, space.id) ?? null;
    }
    const embed = modality === "image" ? space.embedImages : space.embedAudio;
    if (embed !== undefined) await recordTerms(index, [space]);
    checkDeadline();
    return (await embedExample(space, modality, bytes))[0] ?? null;
  }
  const field = "id" in ex ? "id" : "uri" in ex ? "uri" : "sha256";
  const value = "id" in ex ? ex.id : "uri" in ex ? ex.uri : ex.sha256;
  checkDeadline();
  const found = await index.store.query({
    filter: [
      { field: "tree", op: "=", value: index.collection },
      ...filter,
      { field, op: "=", value },
    ],
    vectors: true,
    limit: 1000,
  });
  return storedVector(found, space.id) ?? null;
}

/** The record widened before `embedding` sends a query under "provider-terms" (see `recordQueryTerms`). */
export function recordTerms(index: IndexState, embedding: Embedder[]): Promise<void> {
  return recordQueryTerms(index.store, index.spaces, embedding, {
    readOnly: index.o.readOnly === true,
    lock: () => index.engine.acquireWriter(),
  });
}

export async function exampleVector(
  index: IndexState,
  ex: Example,
  space?: string,
  options?: ReadOptions & { embedQuery?: boolean; filter?: FilterTerm[] },
): Promise<number[] | null> {
  return withDeadline(options, async () => {
    const filter = options?.filter ? await storeTerms(index, { filter: options.filter }) : [];
    const vec = await vectorIn(
      index,
      ex,
      spaceNamed(index, space),
      options?.embedQuery === true,
      filter,
    );
    return vec === null ? null : Array.from(vec);
  });
}

/** The vectors an example ranks by, one per space that has one; none at all is a refusal. */
export async function exampleVectors(
  index: IndexState,
  ex: Example,
  position: number,
  embedQuery: boolean,
  filter: FilterTerm[],
  left?: Map<string, SpaceLeftOut>,
): Promise<ExampleVector[]> {
  const spaces = "vector" in ex ? [spaceNamed(index, ex.space)] : index.spaces;
  const out: ExampleVector[] = [];
  for (const space of spaces) {
    checkDeadline();
    const value = await vectorIn(index, ex, space, embedQuery, filter);
    if (value !== null) out.push({ space: space.id, value, example: position });
    else if (!embedQuery && space.paid === true && ("image" in ex || "audio" in ex)) {
      if (inputsOf(space).includes("image" in ex ? "image" : "audio"))
        left?.set(`${space.id}\0example`, {
          space: space.id,
          input: "example",
          reason: "not_asked",
        });
    }
  }
  if (out.length > 0) return out;
  const media = "image" in ex ? "image" : "audio" in ex ? "audio" : undefined;
  if (media !== undefined && spaces.some((e) => e.paid === true && inputsOf(e).includes(media))) {
    const bytes = fromBase64("image" in ex ? ex.image : (ex as { audio: string }).audio);
    throw new GroveIndexError(
      "invalid_input",
      `This ${media} is not in the index, and a paid embedder embeds nothing for a query.`,
      { details: { sha256: sha256Hex(bytes), reason: "not_indexed" } },
    );
  }
  throw invalid(`No indexed media for ${JSON.stringify(ex)}.`, { example: ex });
}
