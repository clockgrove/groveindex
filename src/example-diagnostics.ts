import { sha256Hex } from "./client-parts.ts";
import type { Example, SpaceLeftOut } from "./contract/find.ts";
import type { EmbedderInput } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { fromBase64 } from "./portable.ts";

type ExampleSpace = { id: string; paid?: boolean; inputs?: readonly EmbedderInput[] };

function paidInput(ex: Example, space: ExampleSpace) {
  const kind = "image" in ex ? "image" : "audio" in ex ? "audio" : undefined;
  return kind !== undefined && space.paid === true && space.inputs?.includes(kind);
}

/** Record a miss only once the space has been tried in every candidate index. */
export function skippedExample(
  ex: Example,
  space: ExampleSpace,
  embedQuery: boolean,
): SpaceLeftOut | undefined {
  if (!embedQuery && paidInput(ex, space))
    return { space: space.id, input: "example", reason: "not_asked" };
}

export async function missingExample(
  ex: Example,
  spaces: ExampleSpace[],
): Promise<GroveIndexError> {
  if ("image" in ex || "audio" in ex) {
    const kind = "image" in ex ? "image" : "audio";
    if (!spaces.some((space) => paidInput(ex, space)))
      return new GroveIndexError("invalid_input", `No indexed media for this ${kind}.`);
    const bytes = fromBase64("image" in ex ? ex.image : ex.audio);
    return notIndexed(kind, await sha256Hex(bytes));
  }
  return new GroveIndexError("invalid_input", `No indexed media for ${JSON.stringify(ex)}.`, {
    details: { example: ex },
  });
}

export function notIndexed(kind: "image" | "audio", sha256: string): GroveIndexError {
  return new GroveIndexError(
    "invalid_input",
    `This ${kind} is not in the index, and a paid embedder embeds nothing for a query.`,
    { details: { sha256, reason: "not_indexed" } },
  );
}
