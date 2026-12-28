/**
 * Writes docs/openapi.json from the server's schemas. `/v1` is frozen: a change that could break a
 * caller is listed and nothing is written.
 */
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { openApi } from "../src/openapi.ts";

type Json = Record<string, unknown>;
type Side = "request" | "answer";

export const SNAPSHOT = join(import.meta.dirname, "../docs/openapi.json");
export const readSnapshot = async () => JSON.parse(await readFile(SNAPSHOT, "utf8")) as Json;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const object = (value: unknown) => (isObject(value) ? value : {});
const list = (value: unknown) => (Array.isArray(value) ? value : []);
/** Text for people, which binds no caller. */
const PROSE = new Set(["description", "summary", "title"]);

/** Changes in a schema that could refuse a request sent today, or surprise a reader of an answer. */
function schemaBreaks(was: unknown, now: unknown, side: Side, at: string): string[] {
  if (isDeepStrictEqual(was, now)) return [];
  if (!isObject(was) || !isObject(now)) return [`${at}: changed`];
  const breaks: string[] = [];
  for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) {
    if (PROSE.has(key) || isDeepStrictEqual(was[key], now[key])) continue;
    const here = `${at}.${key}`;
    if (key === "properties") {
      const [before, after] = [object(was[key]), object(now[key])];
      for (const [name, schema] of Object.entries(before))
        breaks.push(
          ...(name in after
            ? schemaBreaks(schema, after[name], side, `${at}.${name}`)
            : [`${at}.${name}: removed`]),
        );
    } else if (key === "required") {
      const [before, after] = [list(was[key]), list(now[key])];
      const [from, to] = side === "request" ? [after, before] : [before, after];
      for (const name of from)
        if (!to.includes(name))
          breaks.push(`${at}.${name}: ${side === "request" ? "now required" : "now optional"}`);
    } else if (
      // Within v1 an answer's media kinds and hit signals can grow (docs/server.md).
      key === "enum" &&
      (side === "request" || at.endsWith(".media") || at.endsWith(".signals.items.signal")) &&
      key in was &&
      key in now
    ) {
      for (const value of list(was[key]))
        if (!list(now[key]).includes(value)) breaks.push(`${here}: ${String(value)} removed`);
    } else if (key === "anyOf" && key in was && key in now) {
      const [before, after] = [list(was[key]), list(now[key])];
      if (side === "answer" && after.length !== before.length)
        breaks.push(`${here}: another number of shapes`);
      for (const [i, schema] of before.entries()) {
        const kept = after.some((other) => schemaBreaks(schema, other, side, here).length === 0);
        if (!kept) breaks.push(...schemaBreaks(schema, after[i], side, `${here}[${i}]`));
      }
    } else if (["items", "additionalProperties"].includes(key) && isObject(was[key])) {
      breaks.push(...schemaBreaks(was[key], now[key], side, here));
    } else breaks.push(`${here}: changed`);
  }
  return breaks;
}

/** What in the new document could break a caller of the old one. */
export function breakingChanges(was: Json, now: Json): string[] {
  const breaks: string[] = [];
  const resolve = (doc: Json, schema: unknown) => {
    const name = String(object(schema).$ref ?? "")
      .split("/")
      .pop()!;
    return name ? object(object(doc.components).schemas)[name] : schema;
  };
  const contents = (side: Side, old: unknown, next: unknown, at: string) => {
    for (const [type, { schema }] of Object.entries(object(old) as Record<string, Json>)) {
      const other = object(object(next)[type]);
      if (!("schema" in other)) breaks.push(`${at}: ${type} removed`);
      else breaks.push(...schemaBreaks(resolve(was, schema), resolve(now, other.schema), side, at));
    }
  };
  for (const [path, old] of Object.entries(object(was.paths))) {
    const next = object(object(now.paths)[path]);
    for (const [method, value] of Object.entries(object(old))) {
      const at = `${method} ${path}`;
      if (!(method in next)) {
        breaks.push(`${at}: removed`);
        continue;
      }
      if (method === "parameters") {
        if (!isDeepStrictEqual(value, next[method])) breaks.push(`${at}: changed`);
        continue;
      }
      const [before, after] = [object(value), object(next[method])];
      if (before.operationId !== after.operationId) breaks.push(`${at}: operationId changed`);
      for (const [i, parameter] of list(before.parameters).entries())
        breaks.push(
          ...schemaBreaks(parameter, list(after.parameters)[i], "request", `${at} parameter`),
        );
      if (
        list(after.parameters)
          .slice(list(before.parameters).length)
          .some((p) => p.required)
      )
        breaks.push(`${at}: a new parameter is required`);
      if (!before.requestBody && object(after.requestBody).required)
        breaks.push(`${at}: a body is now required`);
      contents(
        "request",
        object(before.requestBody).content,
        object(after.requestBody).content,
        `${at} request`,
      );
      for (const [status, answer] of Object.entries(object(before.responses)))
        contents(
          "answer",
          object(answer).content,
          object(object(after.responses)[status]).content,
          `${at} ${status}`,
        );
    }
  }
  if (!isDeepStrictEqual(was.security, now.security)) breaks.push("security: changed");
  return breaks;
}

if (import.meta.main) {
  const now = JSON.parse(JSON.stringify(openApi())) as Json;
  const was = await readSnapshot().catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const breaks = was ? breakingChanges(was, now) : [];
  if (breaks.length) {
    console.error(`These changes would break callers of /v1:\n${breaks.join("\n")}`);
    process.exitCode = 1;
  } else await writeFile(SNAPSHOT, `${JSON.stringify(now, null, 2)}\n`);
}
