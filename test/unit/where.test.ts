import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { assertSupportedPlatform } from "../../src/platform.ts";
import { checkTerms, compileFilter, parseWhere, resolveOrdered } from "../../src/where.ts";
import { MemoryStore } from "../../src/memory-store.ts";
import type { Fields, Row } from "../../src/store.ts";

const FIELDS = {
  kind: "string",
  subject: "string",
  state: "string",
  title: "string",
  tags: "strings",
  release: "version",
  source: "string",
  widthPx: "number",
  width: "number",
  height: "number",
} as const satisfies Fields;

test("parseWhere reads each operator", () => {
  assert.deepEqual(parseWhere(["kind=model", "state!=draft", "id<5", "id>2"], FIELDS), [
    { field: "kind", op: "=", value: "model" },
    { field: "state", op: "!=", value: "draft" },
    { field: "id", op: "<", value: "5" },
    { field: "id", op: ">", value: "2" },
  ]);
  assert.deepEqual(parseWhere(" kind = a=b ", FIELDS), [{ field: "kind", op: "=", value: "a=b" }]);
});

test("parseWhere maps a strings field to has and keeps quotes literal", () => {
  assert.deepEqual(parseWhere("tags=red", FIELDS), [{ field: "tags", op: "has", value: "red" }]);
  assert.deepEqual(parseWhere("  tags\t= object  ", FIELDS), [
    { field: "tags", op: "has", value: "object" },
  ]);
  assert.deepEqual(parseWhere('title="x"', FIELDS), [{ field: "title", op: "=", value: '"x"' }]);
  assert.throws(() => parseWhere("tags!=red", FIELDS), { code: "invalid_input" });
});

test("parseWhere refuses unknown, empty and operatorless terms", () => {
  for (const bad of ["nope=1", "=1", "kind", "tag=x"]) {
    assert.throws(
      () => parseWhere(bad, FIELDS),
      (e) =>
        e instanceof GroveIndexError && e.code === "invalid_input" && e.details["filter"] === bad,
    );
  }
  assert.throws(() => parseWhere("nope=1", FIELDS), { hint: /kind, subject/ });
});

test("compileFilter emits SQL for each operator", () => {
  assert.equal(compileFilter([], FIELDS), undefined);
  assert.equal(
    compileFilter(
      [
        { field: "kind", op: "=", value: "a" },
        { field: "state", op: "!=", value: "b" },
        { field: "id", op: "<", value: 3 },
        { field: "tags", op: "has", value: "t" },
        { field: "tree", op: "=", value: true },
      ],
      FIELDS,
    ),
    "`kind` = 'a' AND (`state` IS NULL OR `state` != 'b') AND `id` < 3 AND array_has(`tags`, 't') AND `tree` = true",
  );
});

test("compileFilter turns hostile values into one literal", () => {
  for (const v of ["'; DROP TABLE rows; --", "x' OR '1'='1", '"quoted"', "back\\slash'"]) {
    const sql = compileFilter([{ field: "title", op: "=", value: v }], FIELDS);
    assert.equal(sql, `\`title\` = '${v.replaceAll("'", "''")}'`);
  }
});

test("compileFilter refuses unlisted fields, NUL and odd values", () => {
  assert.throws(() => compileFilter([{ field: "x; DROP", op: "=", value: "a" }], FIELDS), {
    code: "invalid_input",
  });
  assert.throws(() => compileFilter([{ field: "kind", op: "=", value: "a\u0000" }], FIELDS), {
    code: "invalid_input",
  });
  assert.throws(() => compileFilter([{ field: "id", op: "=", value: Number.NaN }], FIELDS), {
    code: "invalid_input",
  });
  assert.throws(() => compileFilter([{ field: "kind", op: "has", value: "a" }], FIELDS), {
    code: "invalid_input",
  });
});

test("assertSupportedPlatform refuses only Intel Mac", () => {
  assert.throws(
    () => assertSupportedPlatform({ platform: "darwin", arch: "x64" }),
    (e) => e instanceof GroveIndexError && e.code === "platform_unsupported",
  );
  assert.doesNotThrow(() => assertSupportedPlatform({ platform: "linux", arch: "x64" }));
  assert.doesNotThrow(() => assertSupportedPlatform({ platform: "darwin", arch: "arm64" }));
});

test("compileFilter emits IN for a list, and a term matching nothing for an empty one", () => {
  assert.equal(
    compileFilter([{ field: "source", op: "in", value: ["candidate", "folder"] }], FIELDS),
    "`source` IN ('candidate', 'folder')",
  );
  assert.equal(
    compileFilter([{ field: "release", op: "in", value: [] }], FIELDS),
    "(`release` IS NULL AND `release` IS NOT NULL)",
  );
  assert.throws(() => compileFilter([{ field: "tags", op: "in", value: ["a"] }], FIELDS), {
    code: "invalid_input",
  });
});

test("the memory store matches in, and resolveOrdered orders values as versions", async () => {
  const store = new MemoryStore();
  const row = (key: string, source: "pick" | "candidate" | "folder", release: string) => ({
    key,
    tree: "t",
    id: key,
    uri: key,
    view: "",
    viewKind: "image" as const,
    fields: { source, release },
    path: key,
    sha256: key,
    vectors: {},
  });
  await store.upsert([row("a", "pick", "1"), row("b", "candidate", "2"), row("c", "folder", "10")]);
  const keys = async (filter: Parameters<typeof store.query>[0]["filter"]) =>
    (await store.query({ filter, limit: 10 })).map((h) => h.row.key);
  assert.deepEqual(await keys([{ field: "source", op: "in", value: ["candidate", "folder"] }]), [
    "b",
    "c",
  ]);
  assert.deepEqual(await keys([{ field: "source", op: "in", value: [] }]), []);
  const resolved = await resolveOrdered(
    [
      { field: "kind", op: "=", value: "k" },
      { field: "release", op: "<", value: "10" },
    ],
    FIELDS,
    async (field, others) => {
      assert.equal(field, "release");
      assert.deepEqual(others, [{ field: "kind", op: "=", value: "k" }]);
      return ["10", "9", "1", "2", "11", "9"];
    },
  );
  assert.deepEqual(resolved, [
    { field: "kind", op: "=", value: "k" },
    { field: "release", op: "in", value: ["1", "2", "9"] },
  ]);
  // Only version fields compare as versions; `<` and `>` on other fields are left to the store.
  const plain: Parameters<typeof resolveOrdered>[0] = [{ field: "path", op: "<", value: "10" }];
  assert.deepEqual(
    await resolveOrdered(plain, FIELDS, async () => assert.fail("no values read for path")),
    plain,
  );
});

test("measured dimensions parse as numbers and unavailable dimensions never satisfy inequality", async () => {
  const store = new MemoryStore();
  await store.upsert(
    [2, 10, undefined].map((width, i) => ({
      key: String(i),
      tree: "t",
      id: String(i),
      uri: String(i),
      view: "",
      viewKind: "image" as const,
      path: String(i),
      sha256: "a",
      vectors: {},
      fields: width === undefined ? ({} as Row["fields"]) : { width },
    })),
  );
  for (const [filter, expected] of [
    ["width<10", ["0"]],
    ["width<=10", ["0", "1"]],
    ["width>2", ["1"]],
    ["width>=2", ["0", "1"]],
    ["width=10", ["1"]],
    ["width!=10", ["0", "2"]],
    ["width>-1", ["0", "1"]],
  ] as Array<[string, string[]]>) {
    const parsed = parseWhere(filter, FIELDS);
    assert.equal(typeof parsed[0]!.value, "number");
    assert.deepEqual(
      (await store.query({ filter: parsed, limit: 10 })).map((h) => h.row.key),
      expected,
    );
  }
  assert.equal(
    compileFilter(parseWhere("width!=10", FIELDS), FIELDS),
    "(`width` IS NULL OR `width` != 10)",
  );
  for (const invalid of ["width=Infinity", "height=NaN", "width=", "width=2px", "release<=v3"])
    assert.throws(() => parseWhere(invalid, FIELDS), { code: "invalid_input" });
});

test("parseWhere reads a declared camelCase number field and refuses inclusive bounds on text", () => {
  assert.deepEqual(parseWhere("widthPx>=64", FIELDS), [{ field: "widthPx", op: ">=", value: 64 }]);
  assert.throws(() => parseWhere("kind<=a", FIELDS), /inclusive boundaries require a number field/);
  assert.throws(() => parseWhere("release>=2", FIELDS), { code: "invalid_input" });
});

test("checkTerms accepts terms the declaration allows and refuses the rest", () => {
  const ok = [
    { field: "kind", op: "in" as const, value: ["a"] },
    { field: "tags", op: "has" as const, value: "x" },
    { field: "widthPx", op: "<=" as const, value: 3 },
  ];
  assert.deepEqual(checkTerms(ok, FIELDS), ok);
  for (const term of [
    { field: "tags", op: "=" as const, value: "x" },
    { field: "kind", op: "has" as const, value: "x" },
    { field: "kind", op: ">=" as const, value: "x" },
    { field: "widthPx", op: "=" as const, value: "3" },
    { field: "tree", op: "=" as const, value: "t" },
    { field: "nope", op: "=" as const, value: "x" },
  ])
    assert.throws(() => checkTerms([term], FIELDS), { code: "invalid_input" });
});
