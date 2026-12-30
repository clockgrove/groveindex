import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Command } from "commander";
import { build, main } from "../../src/cli.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const root = join(import.meta.dirname, "../..");
const docsUrl = "https://github.com/clockgrove/groveindex/blob/main/";
const names = readdirSync(join(root, "skills")).sort();
const skill = (name: string) => readFileSync(join(root, "skills", name, "SKILL.md"), "utf8");
const blocks = (text: string, language: string) =>
  [...text.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "gm"))].map(
    (m) => m[1]!,
  );
const slugs = (text: string) =>
  [...text.matchAll(/^#+ (.+)$/gm)].map((m) =>
    m[1]!
      .toLowerCase()
      .replace(/[^\w\- ]/g, "")
      .replaceAll(" ", "-"),
  );

it("each skill has a name, a description that says when to load it, and a short body", () => {
  for (const name of names) {
    const [, front, body] = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(skill(name)) ?? [];
    assert.equal(/^name: (.+)$/m.exec(front!)?.[1], name);
    assert.match(name, /^groveindex(-[a-z0-9]+)*$/);
    const description = /^description: (.+)$/m.exec(front!)?.[1] ?? "";
    assert.ok(description.length <= 1024, `${name}: ${description.length} characters`);
    assert.match(description, /Use when/);
    assert.doesNotMatch(description, /[<>]/);
    assert.ok(body!.split("\n").length < 500);
  }
});

it("every link of a skill leads to a heading of the skill or to a page of the docs", () => {
  for (const name of names) {
    const text = skill(name);
    for (const [, link] of text.matchAll(/\]\(([^)]+)\)/g)) {
      const [target, hash] = link!.split("#");
      assert.ok(target === "" || target!.startsWith(docsUrl), `${name}: ${link}`);
      const file = target === "" ? "" : join(root, target!.slice(docsUrl.length));
      assert.ok(file === "" || existsSync(file), `${name}: ${link}`);
      const page = file === "" ? text : readFileSync(file, "utf8");
      if (hash !== undefined) assert.ok(slugs(page).includes(hash), `${name}: ${link}`);
    }
  }
});

/** The `gidx` lines of the skills' shell blocks, as arguments. */
const commandLines = names
  .flatMap((name) => blocks(skill(name), "sh"))
  .flatMap((block) => block.split("\n"))
  .filter((line) => line.startsWith("gidx "))
  .map((line) => line.split(" ").slice(1));
/** What a line needs that a test does not have: a download, the network or a server. */
const needsMore = (args: string[]) =>
  args.some((a) =>
    ["setup", "mcp", "save-public", "--server", "--feed", "--sitemap"].includes(a),
  ) ||
  args.includes("--url-file") ||
  (args.includes("find-public") && !args.includes("--dry-run"));

it("every command and flag a skill names exists", () => {
  const program = build({ stdout: () => {}, stderr: () => {} });
  const flags = (c: Command) => c.options.flatMap((o) => [o.long, o.short]);
  for (const args of commandLines) {
    const command = program.commands.find((c) => args.includes(c.name()));
    assert.ok(command, args.join(" "));
    const known = new Set([...flags(program), ...flags(command)]);
    for (const flag of args.filter((a) => a.startsWith("-")))
      assert.ok(known.has(flag), `gidx ${args.join(" ")}: ${flag}`);
  }
  assert.ok(commandLines.some(needsMore) && !commandLines.every(needsMore));
});

it("the examples that need no download run", async (t) => {
  const dir = await tempDir("skills");
  cleanupLast(t, dir);
  const media = join(dir, "media");
  await mkdir(join(media, "lamps"), { recursive: true });
  await writeFile(join(media, "lamps/lantern.png"), "a red lantern");
  await writeFile(join(media, "notes.md"), "# Harbour notes\n\nThe boats leave at five.\n");
  await writeFile(join(media, "ferry.md"), "# Ferry times\n\nThe last ferry is at nine.\n");
  const page = { markdown: "# Tides", metadata: { sourceURL: "https://example.com/tides" } };
  await writeFile(join(media, "crawl.json"), JSON.stringify({ success: true, data: page }));
  const env = { GROVEINDEX_STATE: join(dir, "state") };
  Object.assign(process.env, env);
  const here = process.cwd();
  t.after(() => process.chdir(here));

  // The commands, in the folder they index.
  process.chdir(media);
  for (const args of commandLines.filter((line) => !needsMore(line))) {
    let stderr = "";
    const io = { stdout: () => {}, stderr: (text: string) => void (stderr += text) };
    assert.equal(await main([...args, "--embedder", "scripted"], io), 0, `${args}: ${stderr}`);
  }

  // The MCP calls, over stdio.
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [join(root, "src/cli.ts"), "mcp", "--folder", media, "--embedder", "scripted"],
      env: { ...(process.env as Record<string, string>), ...env },
      stderr: "ignore",
    }),
  );
  t.after(() => client.close());
  const calls = names.flatMap((name) => blocks(skill(name), "json")).flatMap((b) => JSON.parse(b));
  assert.ok(calls.length > 0);
  for (const call of calls) {
    const result = await client.callTool(call);
    assert.ok(!result.isError, `${JSON.stringify(call)}: ${JSON.stringify(result.content)}`);
  }

  // The programs: the one that opens a local index runs, with the offline embedder for the model.
  process.chdir(dir);
  const entries = {
    '"@clockgrove/groveindex"': join(root, "src/index.ts"),
    '"@clockgrove/groveindex/client"': join(root, "src/client.ts"),
  };
  for (const [i, program] of names.flatMap((name) => blocks(skill(name), "ts")).entries()) {
    const [, imported, from] = /^import \{([^}]+)\} from ("[^"]+");$/m.exec(program) ?? [];
    const entry = pathToFileURL(entries[from as keyof typeof entries]).href;
    const exported = await import(entry);
    for (const name of imported!
      .split(",")
      .map((n) => n.trim())
      .filter(Boolean))
      assert.ok(name in exported, `${from} exports ${name}`);
    if (!program.includes('backend: "local"')) continue;
    const offline = program
      .replace(from!, JSON.stringify(entry))
      .replace('await loadSiglip2(".models")', `new (await import("${entry}")).ScriptedEmbedder()`);
    assert.notEqual(offline, program.replace(from!, JSON.stringify(entry)));
    const file = join(dir, `example-${i}.ts`);
    await writeFile(file, offline);
    const printed: string[] = [];
    t.mock.method(console, "log", (...values: unknown[]) => void printed.push(values.join(" ")));
    t.mock.method(console, "error", (...values: unknown[]) => assert.fail(values.join(" ")));
    await import(pathToFileURL(file).href);
    assert.match(printed.join("\n"), /^1 note-1 /);
  }
});
