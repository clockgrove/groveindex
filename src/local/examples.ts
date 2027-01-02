/** The vectors an example ranks by. */
import { textImage, missingMedia } from "../text-image.ts";
import { checkDeadline, type ReadOptions, withDeadline } from "../deadline.ts";
import type { Example, SpaceLeftOut } from "../contract/find.ts";
import { fromBase64 } from "../portable.ts";
import { type Embedder, inputsOf } from "../embedder.ts";
import { missingExample, skippedExample } from "../example-diagnostics.ts";
import { validVector } from "../supplied-vector.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST } from "../model-manifest.ts";
import { type ExampleVector, NOTHING_HELD, storedVector } from "../find.ts";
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
    if (!validVector(v, space.dimension)) {
      throw invalid(
        `A vector example needs ${space.dimension} finite Float32 numbers in ${space.id}.`,
        {
          space: space.id,
          dimension: space.dimension,
        },
      );
    }
    return Float32Array.from(v);
  }
  if ("image" in ex || "audio" in ex) {
    if (textImage()) throw missingMedia();
    const modality = "image" in ex ? "image" : "audio";
    if (!inputsOf(space).includes(modality)) return null;
    const bytes = fromBase64("image" in ex ? ex.image : ex.audio);
    if (space.paid === true && !embedQuery) {
      return (
        (await storedVector(index.store, space.id, {
          filter: [
            { field: "tree", op: "=", value: index.collection },
            ...filter,
            { field: "sha256", op: "=", value: sha256Hex(bytes) },
          ],
          modality,
        })) ?? null
      );
    }
    const embed = modality === "image" ? space.embedImages : space.embedAudio;
    if (embed !== undefined) await recordTerms(index, [space]);
    checkDeadline();
    return (await embedExample(space, modality, bytes))[0] ?? null;
  }
  const field = "id" in ex ? "id" : "uri" in ex ? "uri" : "sha256";
  const value = "id" in ex ? ex.id : "uri" in ex ? ex.uri : ex.sha256;
  return (
    (await storedVector(index.store, space.id, {
      filter: [
        { field: "tree", op: "=", value: index.collection },
        ...filter,
        { field, op: "=", value },
      ],
    })) ?? null
  );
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
    // Keep the empty ranking (and its place in fusion) without loading a media tower.
    if (
      index.o.oneShot &&
      (("image" in ex && space.id === MODEL_MANIFEST.id) ||
        ("audio" in ex && space.id === CLAP_MANIFEST.id)) &&
      !textImage() &&
      !space.paid &&
      (await index.store.mayHold?.(["image", "audio"], space.id)) === false
    ) {
      out.push({ space: space.id, value: NOTHING_HELD, example: position });
      continue;
    }
    const value = await vectorIn(index, ex, space, embedQuery, filter);
    if (value !== null) out.push({ space: space.id, value, example: position });
    else {
      const skipped = skippedExample(ex, exampleSpace(space), embedQuery);
      if (skipped) left?.set(`${space.id}\0example`, skipped);
    }
  }
  if (out.length > 0) return out;
  throw await missingExample(ex, spaces.map(exampleSpace));
}

function exampleSpace(space: Embedder) {
  return { id: space.id, paid: space.paid, inputs: inputsOf(space) };
}
