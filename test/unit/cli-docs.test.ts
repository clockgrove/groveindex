import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import type { Command } from "commander";
import { build, main } from "../../src/cli.ts";
import { cleanup, tempDir } from "../helpers/fixture.ts";

const root = join(import.meta.dirname, "../..");
/** Each command that does something, with its options. */
function commands(command: Command, path: string[] = []): [name: string, options: string[]][] {
  const { commands: below, options } = command;
  const own: [string, string[]] = [path.join(" "), options.map((o) => o.long!)];
  return [
    ...(below.length === 0 || path.length === 0 ? [own] : []),
    ...below.flatMap((c) => commands(c, [...path, c.name()])),
  ];
}

const flags = (text: string) => new Set(text.match(/(?<![\w-])--[a-z][\w-]*/g) ?? []);

it("docs/cli.md lists every command with every option it takes, and no others", async () => {
  const text = await readFile(join(root, "docs/cli.md"), "utf8");
  const program = new Map(commands(build({ stdout: () => {}, stderr: () => {} })));
  const listed = text.split("\n## Commands\n")[1]!.split("\n### ")[0]!;
  assert.deepEqual(
    [...listed.matchAll(/^\| `gidx ([a-z -]+?)(?: [[<].*?)?`/gm)].map((m) => m[1]).sort(),
    [...program.keys()].filter(Boolean).sort(),
  );

  const global = new Set([...program.get("")!, "--help"]);
  const table = text.split("\n## Global options\n")[1]!.split("\n## ")[0]!;
  const rows = [...table.matchAll(/^\| (`-.*?) +\|/gm)].map((m) => m[1]!);
  assert.deepEqual([...flags(rows.join(" "))].sort(), [...global].sort());

  const sections = new Map(
    text
      .split(/^### gidx /m)
      .slice(1)
      .map((section) => [section.split("\n")[0]!, section.split(/^## /m)[0]!]),
  );
  const problems: string[] = [];
  for (const [command, options] of program) {
    if (!command) continue;
    const documented = flags(sections.get(command) ?? "");
    for (const option of options)
      if (!global.has(option) && !documented.has(option))
        problems.push(`gidx ${command} ${option} is missing`);
  }
  const known = new Set([...global, ...[...program.values()].flat()]);
  for (const [command, section] of sections)
    for (const option of flags(
      [...section.matchAll(/^\| (`-.*?) +\|/gm)].map((m) => m[1]).join(" "),
    ))
      if (!known.has(option)) problems.push(`gidx ${command} has no ${option}`);
  assert.deepEqual(problems, []);
});

const failure = async (...args: string[]) => {
  let stderr = "";
  const io = { stdout: () => {}, stderr: (text: string) => void (stderr += text) };
  assert.equal(await main([...args, "--json"], io), 1);
  return JSON.parse(stderr).error;
};

it("says to give a command when there is none", async () => {
  for (const args of [[], ["keys"]]) {
    const { code, message } = await failure(...args);
    assert.deepEqual([code, message], ["invalid_input", "Give a command."]);
  }
});

it("names the variable of a server's key that is not set", async () => {
  const { code, details } = await failure(
    "status",
    "--server",
    "http://x",
    "--server-key-env",
    "UNSET",
  );
  assert.deepEqual([code, details], ["credential_missing", { keyEnv: "UNSET" }]);
});

it("docs/cli.md prints the error of an unknown filter field as the command does", async (t) => {
  const folder = await tempDir("cli-docs");
  t.after(() => cleanup(folder));
  const text = await readFile(join(root, "docs/cli.md"), "utf8");
  const shown = text.split("the error goes to stderr as JSON:\n\n```json\n")[1]!.split("\n```")[0]!;
  const error = await failure(
    "find",
    "lamp",
    "--where",
    "bogus=1",
    "--folder",
    folder,
    "--embedder",
    "scripted",
  );
  assert.deepEqual({ error }, JSON.parse(shown));
});
