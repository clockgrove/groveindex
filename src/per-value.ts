import type { FindQuery } from "./contract/find.ts";
import { GroveIndexError } from "./errors.ts";
import type { Fields, Scalar, SidecarFields } from "./store.ts";

/** A fresh allowance for one traversal, including the hits before the cursor. */
export function perValue(rule: FindQuery["perValue"], fields?: Fields) {
  if (rule === undefined) return;
  if (
    !rule ||
    typeof rule.field !== "string" ||
    !Number.isSafeInteger(rule.limit) ||
    rule.limit < 1 ||
    (fields && !Object.hasOwn(fields, rule.field))
  )
    throw new GroveIndexError(
      "invalid_input",
      "perValue requires a declared field and a positive integer limit.",
    );

  const counts = new Map<Scalar, number>();
  return (values: SidecarFields) => {
    if (!Object.hasOwn(values, rule.field)) return true;
    const value = values[rule.field];
    if (value === undefined) return true;
    const members = new Set(Array.isArray(value) ? value : [value]);
    for (const member of members) if ((counts.get(member) ?? 0) >= rule.limit) return false;
    for (const member of members) counts.set(member, (counts.get(member) ?? 0) + 1);
    return true;
  };
}
