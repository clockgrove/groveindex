import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { checkBody, REQUEST_SCHEMAS } from "../src/wire.ts";

const many = <T>(value: T, length = 5_000) => Array.from({ length }, () => value);

test("a long list that one option of a union takes is valid", () => {
  const either = z.union([z.array(z.string()), z.array(z.number())]);
  for (const list of [many("a"), many(1)])
    assert.deepEqual(checkBody(either, list), { data: list });
  const { issues } = checkBody(either, [...many("a"), 1]);
  assert.deepEqual(
    issues?.map(({ path }) => path),
    [[5_000]],
  );
});

test("long valid lists and records pass", () => {
  const filter = [{ field: "id", op: "in" as const, value: [...many("a"), ...many(1)] }];
  for (const [op, body] of [
    ["find", { words: "a", filter }],
    ["find", { where: many("id=a") }],
    ["find", { like: many({ id: "a" }, 200) }],
    ["find", { like: { vector: many(0.5) } }],
    ["list", { filter }],
    ["outliers", { ids: many("a") }],
    ["patch", { ids: many("a"), fields: { tags: many("b") } }],
    ["remove", { ids: many("a") }],
    ["put", { documents: many({ id: "a", markdown: "b", fields: { tags: ["c"] } }, 200) }],
  ] as const) {
    const { issues, data } = checkBody<unknown>(REQUEST_SCHEMAS[op], body) as {
      issues?: unknown;
      data?: unknown;
    };
    assert.equal(issues, undefined, op);
    assert.deepEqual(data, body);
  }
});
