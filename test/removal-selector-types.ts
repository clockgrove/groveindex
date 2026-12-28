import type { RemoveSelector } from "../src/contract/removal.ts";

const filter = [{ field: "folder", op: "=" as const, value: "birds" }];
const ids = ["a"];
const all = true as const;
const withFilter = { all, filter };
const withIds = { all, ids };
const byBoth = { filter, ids };

export const selections: RemoveSelector[] = [
  "a",
  ids,
  { filter },
  { all },
  // @ts-expect-error all cannot be combined with a filter
  withFilter,
  // @ts-expect-error all cannot be combined with ids
  withIds,
  // @ts-expect-error a filter cannot be combined with ids
  byBoth,
];
