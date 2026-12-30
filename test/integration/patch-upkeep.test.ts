import { test } from "node:test";
import { patchDuringMerge } from "../helpers/patch-upkeep.ts";

test("patches and a search share the documents table with a bounded background merge", async (t) =>
  patchDuringMerge(t));
