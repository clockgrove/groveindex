import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWhere } from "../../src/where.ts";
import { FIELDS } from "../helpers/source.ts";

test("filter whitespace around the field and the value is trimmed by the parser", () => {
  for (const filter of ["tags=object", "tags = object", "  tags\t= object  "]) {
    assert.deepEqual(parseWhere(filter, FIELDS), [{ field: "tags", op: "has", value: "object" }]);
  }
});
