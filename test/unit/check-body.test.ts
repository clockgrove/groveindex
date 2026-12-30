import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { checkBody, REQUEST_SCHEMAS } from "../../src/wire.ts";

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

test("the check stops at the first bad entry of short lists too, and names a few unknown keys", () => {
  const lists = many(many(0, 50), 50);
  const { issues } = checkBody(z.array(z.array(z.string())), lists);
  assert.deepEqual(
    issues?.map(({ path }) => path),
    [[0, 0]],
  );
  const keys = Object.fromEntries(many(0).map((value, i) => [`k${i}`, value]));
  const { issues: unknown } = checkBody(z.strictObject({}), keys);
  assert.ok(JSON.stringify(unknown).length < 500);
});
