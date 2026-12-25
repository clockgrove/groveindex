/** The parts an app takes from GroveIndex and never writes itself: an index, a reranker, a blob source. */
import { GroveIndexError } from "./errors.ts";

/**
 * The mark on them. A registered symbol, so that the package's entries and copies know each other's
 * parts. The package root does not export it, which is what makes the types refuse an app's own.
 */
export const OWN: unique symbol = Symbol.for("@clockgrove/groveindex/own");

const FROM = {
  index: "`openIndex` or `GroveIndexClient`",
  reranker: "`loadReranker` or `hostedReranker`",
  "blob source": "`openBlobSource`",
};

export type OwnPart = keyof typeof FROM;

/** Marks a part GroveIndex made. The mark is not enumerable: JSON and a spread leave it out. */
export const own = <T extends { readonly [OWN]: OwnPart }>(
  kind: T[typeof OWN],
  part: Omit<T, typeof OWN>,
): T => Object.defineProperty(part, OWN, { value: kind }) as T;

/** Refuses a part GroveIndex did not make. */
export function checkOwn(kind: OwnPart, part: unknown): void {
  if ((part as { [OWN]?: unknown } | null | undefined)?.[OWN] === kind) return;
  throw new GroveIndexError("invalid_input", `GroveIndex did not make this ${kind}.`, {
    hint: `Use one from ${FROM[kind]}.`,
  });
}
