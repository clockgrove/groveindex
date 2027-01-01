/**
 * Writes docs/reference.md: every export of the package root with its declaration, as the compiler
 * emits it. The pull request that sets a release's version runs `node scripts/reference.ts`, and no
 * other one: ci.yml there, and release.yml, run it with `--check`, which fails when the page is out
 * of date.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, posix } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(import.meta.dirname, "..");
const PAGE = join(root, "docs/reference.md");

export interface Declaration {
  name: string;
  file: string;
  /** The declaration and its comment. */
  text: string;
  isType: boolean;
}

/** Where a page section's exports are declared: a file, or a folder of them. */
const SECTIONS: [title: string, places: string[]][] = [
  ["Open an index", ["open-index", "local", "local/", "client", "rerank"]],
  [
    "Search, read and write",
    ["contract/", "find", "find-across", "sync-source", "deadline", "portable", "errors"],
  ],
  [
    "Documents and sources",
    ["source", "folder", "feed", "push", "secrets", "formats", "conversion", "passages"],
  ],
  ["Folders and the state folder", ["surface", "paths"]],
  ["Embedders and transcribers", ["embedder", "transcriber", "local-endpoint", "scripted"]],
  ["Local models", ["siglip2", "text-model", "clap", "speech", "device", "cuda"]],
  ["Model setup", ["setup", "download", "model-manifest", "baseline"]],
  ["Hosted embedders", ["hosted/"]],
  ["Audio and video", ["media"]],
  [
    "Stores and collections",
    [
      "store",
      "memory-store",
      "open-store",
      "collections",
      "blob-source",
      "index-format",
      "removal",
    ],
  ],
  ["Web pages", ["web/"]],
  ["Public search", ["public/"]],
  ["Server and access", ["server", "tenant", "query-caps", "keys", "token"]],
];

const START =
  /^(?:export )?(?:declare )?(?:abstract )?(function|const|class|interface|type) ([\w$]+)/;

/** The top-level declarations of one emitted file, with overloads together. */
function declarations(source: string): Map<string, { text: string; isType: boolean }> {
  const found = new Map<string, { text: string; isType: boolean }>();
  const lines = source.split("\n");
  let comment: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("/**")) {
      comment = [];
      while (!lines[i]!.includes("*/")) comment.push(lines[i++]!);
      comment.push(lines[i]!);
      continue;
    }
    const [, keyword, name] = START.exec(line) ?? [];
    if (!name) continue;
    const start = i;
    // A declaration ends at the first line back at the margin that closes it.
    while (!/[;}]$/.test(lines[i]!) || (i > start && /^\s/.test(lines[i]!))) i++;
    const body = lines
      .slice(start, i + 1)
      .join("\n")
      // A private member, with its comment, and the mark of what only GroveIndex makes.
      .replace(
        /^ {4}(?:\/\*\*(?:(?!\*\/)[\s\S])*\*\/\n {4})?(?:private |#private|(?:readonly |get )\[OWN\])[^\n]*\n/gm,
        "",
      )
      .replace(/^(export )?(declare )?/, "");
    const text = [...comment, body].join("\n");
    const before = found.get(name);
    found.set(name, {
      text: before ? `${before.text}\n${text}` : text,
      isType: keyword === "interface" || keyword === "type",
    });
    comment = [];
  }
  return found;
}

/** Every export of the package root, and every name its files declare. */
export function readExports(): { exports: Declaration[]; declared: Set<string> } {
  const out = mkdtempSync(join(tmpdir(), "reference-"));
  try {
    execFileSync(process.execPath, [
      join(root, "node_modules/typescript/lib/tsc.js"),
      ...["-p", join(root, "tsconfig.build.json"), "--emitDeclarationOnly", "--outDir", out],
    ]);
    const files = new Map<string, string>();
    const read = (file: string) => {
      if (!files.has(file))
        files.set(file, readFileSync(`${isAbsolute(file) ? file : join(out, file)}.d.ts`, "utf8"));
      return files.get(file)!;
    };
    // A file of the package by its path in `src`, one of another package by its full path.
    const resolve = (from: string, to: string) =>
      (to.startsWith(".")
        ? posix.join(posix.dirname(from), to)
        : fileURLToPath(import.meta.resolve(to)).replaceAll("\\", "/")
      ).replace(/\.[tj]s$/, "");
    const lookUp = (file: string, name: string): Declaration => {
      const own = declarations(read(file)).get(name);
      if (own) return { name, file, ...own };
      for (const [, names, from] of read(file).matchAll(
        /^(?:export|import) (?:type )?\{([^}]*)\} from "(.+)";/gm,
      ))
        if (names!.split(",").some((n) => n.replace("type ", "").trim() === name))
          return isAbsolute(resolve(file, from!)) && !isAbsolute(file)
            ? { ...lookUp(resolve(file, from!), name), file }
            : lookUp(resolve(file, from!), name);
      throw new Error(`${file} does not declare ${name}`);
    };
    const exportsOf = (file: string): Declaration[] => {
      const source = read(file);
      const own = [
        ...source.matchAll(/^export (?:declare )?(?:function|const|class|interface|type) (\w+)/gm),
      ];
      const listed = [...source.matchAll(/^export (?:type )?\{([^}]*)\} from "(.+)";/gm)];
      const stars = [...source.matchAll(/^export (?:type )?\* from "(.+)";/gm)];
      return [
        ...own.map((m) => lookUp(file, m[1]!)),
        ...listed.flatMap(([, names, from]) =>
          names!
            .split(",")
            .map((n) => n.replace("type ", "").trim())
            .filter(Boolean)
            .map((n) => lookUp(from!.startsWith(".") ? resolve(file, from!) : file, n)),
        ),
        ...stars.flatMap((m) => exportsOf(resolve(file, m[1]!))),
      ];
    };
    const found = new Map(exportsOf("index").map((d) => [d.name, d]));
    const declared = new Set<string>();
    for (const [file, source] of files)
      if (!isAbsolute(file)) for (const name of declarations(source).keys()) declared.add(name);
    return { exports: [...found.values()], declared };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

export function page(exports: Declaration[]): string {
  const left = new Set(exports);
  const parts = [
    "# Library reference",
    "",
    "Every export of `@clockgrove/groveindex`, as TypeScript declares it. [Use the library](library.md) explains how they work together. `pnpm reference` writes this page for each release.",
  ];
  for (const [title, places] of SECTIONS) {
    const here = exports
      .filter((d) => places.some((p) => (p.endsWith("/") ? d.file.startsWith(p) : d.file === p)))
      .sort((a, b) => Number(a.isType) - Number(b.isType) || (a.name < b.name ? -1 : 1));
    if (here.length === 0) continue;
    parts.push("", `## ${title}`);
    for (const d of here) {
      left.delete(d);
      parts.push("", `### ${d.name}`, "", "```ts", d.text, "```");
    }
  }
  if (left.size > 0)
    throw new Error(`No section for ${[...left].map((d) => `${d.name} (${d.file})`).join(", ")}`);
  const biome = join(root, "node_modules/@biomejs/biome/bin/biome");
  return execFileSync(process.execPath, [biome, "format", "--stdin-file-path=docs/reference.md"], {
    cwd: root,
    encoding: "utf8",
    input: `${parts.join("\n")}\n`,
  });
}

if (import.meta.main) {
  const now = page(readExports().exports);
  if (!process.argv.includes("--check")) writeFileSync(PAGE, now);
  else if (readFileSync(PAGE, "utf8") !== now) {
    console.error("docs/reference.md is out of date: run `pnpm reference` and commit the page.");
    process.exitCode = 1;
  }
}
