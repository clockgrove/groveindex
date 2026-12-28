import { GroveIndexError } from "./errors.ts";

/** Check before conversion or serialization can discard one of the choices. */
export function checkAllAlone(selector: string | object): void {
  if (typeof selector !== "object" || !selector || !("all" in selector)) return;
  if (Array.isArray(selector) || "ids" in selector || "filter" in selector || "where" in selector)
    throw new GroveIndexError("invalid_input", "Give `all` alone.");
}
