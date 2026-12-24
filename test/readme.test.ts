import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "src", "cli.ts");
const INDEX_URL = pathToFileURL(join(ROOT, "src", "index.ts")).href;
const TIMEOUT = { timeout: 120_000 };

interface Block {
  lang: string;
  code: string;
  expected: string;
}

const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
const lines = readme.split(/\r?\n/);

function fenceAt(from: number): { lang: string; code: string; end: number } | undefined {
  const open = /^```(\w*)\s*$/.exec(lines[from] ?? "");
  if (!open) return undefined;
  let end = from + 1;
  while (end < lines.length && !/^```\s*$/.test(lines[end] ?? "")) end++;
  return { lang: open[1] ?? "", code: lines.slice(from + 1, end).join("\n"), end };
}

function checkedBlocks(): Block[] {
  const blocks: Block[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]?.trim() !== "<!-- checked -->") continue;
    let at = i + 1;
    while (lines[at]?.trim() === "") at++;
    const block = fenceAt(at);
    assert.ok(block && (block.lang === "sh" || block.lang === "ts"), `block after line ${i + 1}`);
    let next = block.end + 1;
    let expected: string | undefined;
    for (; next < lines.length; next++) {
      const f = fenceAt(next);
      if (!f) continue;
      if (f.lang === "text") expected = f.code;
      break;
    }
    assert.notEqual(expected, undefined, `no text block after the block at line ${i + 1}`);
    blocks.push({ lang: block.lang, code: block.code, expected: expected ?? "" });
    i = block.end;
  }
  return blocks;
}

function normalize(text: string): string {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trimEnd();
}

function words(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(line); m; m = re.exec(line)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function title(block: Block): string {
  const first = block.code.split("\n").find((l) => l.trim() && !l.trim().startsWith("#"));
  return (first ?? block.code).trim();
}

const blocks = checkedBlocks();
const shBlocks = blocks.filter((b) => b.lang === "sh");
const tsBlocks = blocks.filter((b) => b.lang === "ts");
const hasBash = !spawnSync("bash", ["--version"]).error;

let dir: string;
// Where the reader's shell is after the last block: a block's `cd` carries to the next, as in a terminal.
let cwd: string;
let env: Record<string, string>;

function run(command: string, args: string[], at = dir) {
  const r = spawnSync(command, args, {
    cwd: at,
    env,
    encoding: "utf8",
    timeout: 100_000,
  });
  assert.equal(r.error, undefined);
  return r;
}

function assertOutput(r: ReturnType<typeof run>, block: Block) {
  const detail = `\nstderr:\n${r.stderr}`;
  assert.equal(r.status, 0, `exit ${r.status}${detail}`);
  assert.equal(normalize(r.stdout), normalize(block.expected), detail);
}

async function runBackground(args: string[], exports: Record<string, string>) {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd,
    env: { ...env, ...exports },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (c: string) => {
    err += c;
  });
  const started = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no output in 30 s\n${err}`)), 30_000);
    child.stdout.setEncoding("utf8").on("data", (c: string) => {
      out += c;
      if (out.includes("\n")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code} before printing a line\n${err}`));
    });
  });
  await started;
  return child;
}

function stop(child: ChildProcess | undefined) {
  if (child && child.exitCode === null) child.kill();
}

describe("README checked blocks", () => {
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "gidx-readme-"));
    cwd = dir;
    await mkdir(join(dir, "state"));
    await mkdir(join(dir, "models"));
    env = {
      ...(process.env as Record<string, string>),
      GROVEINDEX_STATE: join(dir, "state"),
      GROVEINDEX_MODELS: join(dir, "models"),
      GIDX_CLI: CLI,
    };
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("has at least one sh block and exactly one ts block", () => {
    assert.ok(shBlocks.length >= 1);
    assert.equal(tsBlocks.length, 1);
  });

  // Blocks share one directory and run in README order, so these tests run in sequence.
  for (const block of blocks) {
    const skip = block.lang === "sh" && !hasBash ? "bash is not available" : false;
    it(`${block.lang}: ${title(block)}`, { ...TIMEOUT, skip }, async () => {
      if (block.lang === "sh") await runSh(block);
      else await runTs(block);
    });
  }

  async function runSh(block: Block) {
    const prelude = 'set -e\ngidx() { node "$GIDX_CLI" "$@"; }\n';
    const foreground: string[] = [];
    const exports: Record<string, string> = {};
    let background: ChildProcess | undefined;
    try {
      for (const line of block.code.split("\n")) {
        const t = line.trim();
        const exp = /^export\s+(\w+)=(.*)$/.exec(t);
        if (exp) exports[exp[1] ?? ""] = words(exp[2] ?? "")[0] ?? "";
        if (t.endsWith(" &")) {
          const args = words(t.slice(0, -2));
          assert.equal(args[0], "gidx", `background line: ${t}`);
          background = await runBackground(args.slice(1), exports);
        } else {
          foreground.push(line);
        }
      }
      const pwdFile = join(dir, "pwd.txt");
      const savePwd = `\nnode -e 'require("fs").writeFileSync(process.argv[1], process.cwd())' "${pwdFile.replace(/\\/g, "/")}"\n`;
      // From a file, not `bash -c`: Windows' command line would fold the block's `\\` into `\`.
      const script = join(dir, "block.sh");
      await writeFile(script, prelude + foreground.join("\n") + savePwd);
      assertOutput(run("bash", [script.replace(/\\/g, "/")], cwd), block);
      cwd = await readFile(pwdFile, "utf8");
    } finally {
      stop(background);
    }
  }

  async function runTs(block: Block) {
    for (const [name] of block.code.matchAll(/media\/[\w.-]+\.(?:png|jpg)/g)) {
      const target = join(dir, name);
      await mkdir(dirname(target), { recursive: true });
      // A distinct small PNG per file, coloured from its name.
      const png = new PNG({ width: 8, height: 8 });
      const shade = [...name].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 256;
      for (let p = 0; p < png.data.length; p += 4) png.data.set([shade, 255 - shade, 128, 255], p);
      await writeFile(target, PNG.sync.write(png));
    }
    let code = block.code
      .split("\n")
      .filter((l) => !l.includes("setupModel("))
      .join("\n")
      .replace(/await loadSiglip2\([^)]*\)/g, "new ScriptedEmbedder()")
      .replace(/"@clockgrove\/groveindex"/g, JSON.stringify(INDEX_URL));
    if (!/\bScriptedEmbedder\b[^;]*\bfrom\b/.test(code)) {
      code = code.replace(
        /import\s*\{([^}]*)\}\s*from\s*(["'][^"']*index\.ts["'])/,
        (_m, names, from) => {
          return `import {${names.replace(/\s+$/, "")}, ScriptedEmbedder } from ${from}`;
        },
      );
    }
    const file = join(dir, "readme-example.mts");
    await writeFile(file, code);
    assertOutput(run(process.execPath, [file]), block);
  }

  it("every json block parses, and the MCP config's server takes each call", TIMEOUT, async () => {
    const configs: { args: string[] }[] = [];
    const calls: { name: string; arguments: Record<string, unknown> }[] = [];
    for (let i = 0; i < lines.length; i++) {
      const f = fenceAt(i);
      if (!f) continue;
      i = f.end;
      if (f.lang !== "json") continue;
      const value = JSON.parse(f.code) as {
        mcpServers?: Record<string, { args?: string[] }>;
        name?: string;
        arguments?: Record<string, unknown>;
      };
      if (value.name && value.arguments)
        calls.push({ name: value.name, arguments: value.arguments });
      for (const s of Object.values(value.mcpServers ?? {})) {
        if (s.args?.[0] === "mcp" && s.args[1] === "--folder") configs.push({ args: s.args });
      }
    }
    assert.ok(configs.length >= 1, "an mcpServers config with mcp --folder");
    assert.ok(calls.length >= 1, "a tool call");
    for (const config of configs) {
      const folder = join(dir, "mcp-folder");
      await mkdir(folder, { recursive: true });
      const args = [...config.args];
      args[2] = folder;
      const client = new Client({ name: "readme", version: "0" });
      try {
        await client.connect(
          new StdioClientTransport({
            command: process.execPath,
            args: [CLI, ...args, "--embedder", "scripted"],
            cwd: dir,
            env,
            stderr: "ignore",
          }),
        );
        const names = (await client.listTools()).tools.map((t) => t.name);
        for (const n of ["find", "put", "index", "status"]) assert.ok(names.includes(n), n);
        for (const call of calls) {
          const answer = await client.callTool(call);
          assert.notEqual(answer.isError, true, JSON.stringify(answer.content));
        }
      } finally {
        await client.close();
      }
    }
  });
});
