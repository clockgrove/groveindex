import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { createHash } from "node:crypto";
import { ConvertError } from "@clockgrove/groveconvert";
import type { CanonicalDocument, DocumentWithAssets, Estimate } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { runSandbox } from "./sandbox.ts";

const ext = extname(import.meta.filename);

// Recreate the installed dependency graph under private names. In particular,
// pnpm links often point outside a package and hoisted installs share a root
// with unrelated applications. Neither the project nor its ancestors are mounted.
function runtime() {
  const files: [string, string][] = [
    [join(import.meta.dirname, "../package.json"), "/app/package.json"],
  ];
  const links: [string, string][] = [];
  for (const name of ["parser-worker", "canonical", "version", "errors"]) {
    files.push([join(import.meta.dirname, name + ext), "/app/src/" + name + ext]);
  }
  const packages = new Map<string, string>();
  function mount(from: string, parent: string, name: string) {
    const paths = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    const location = paths
      .filter((p) => p.endsWith("/node_modules"))
      .map((p) => join(p, name))
      .find((p) => existsSync(join(p, "package.json")));
    if (!location) return;
    const root = realpathSync(location);
    const dest = join(parent, "node_modules", name);
    const known = packages.get(root);
    const dir = known ?? "/deps/" + packages.size;
    links.push([dir + "/pkg", dest]);
    if (known) return;
    packages.set(root, dir);
    files.push([root, dir + "/pkg"]);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const dep of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      mount(root, dir, dep);
    }
  }
  for (const name of ["@clockgrove/groveconvert", "ajv", "ajv-formats", "csv-parse"])
    mount(import.meta.dirname, "/app", name);
  return { files, links };
}

let modules: ReturnType<typeof runtime> | undefined;
export type Request = { name: string } & (
  | { op: "detect" }
  | { op: "text"; mediaType: string }
  | { op: "convert" | "estimate"; converter: string }
);
async function parse<T>(bytes: Uint8Array, request: Request): Promise<T> {
  try {
    // Limit Wasm reservations to 4096 pages (256 MiB) so Node can load
    // TypeScript and start the GroveConvert worker within RLIMIT_AS.
    const { stdout, stderr, code } = await runSandbox(
      process.execPath,
      [
        "--disable-wasm-trap-handler",
        "--wasm-max-mem-pages=4096",
        "--v8-pool-size=1",
        "/app/src/parser-worker" + ext,
      ],
      {
        input: bytes,
        stdin: Buffer.from(JSON.stringify(request)),
        runtime: (modules ??= runtime()),
      },
    );
    if (code !== 0) throw new Error(stderr);
    const reply = JSON.parse(Buffer.from(stdout).toString());
    if (reply.error) {
      const { kind, code, message, details } = reply.error;
      if (kind === "convert") throw new ConvertError(code, message, details);
      if (kind === "index") throw new GroveIndexError(code, message, { details });
      throw new Error(message);
    }
    if (!("value" in reply)) throw new Error("Missing parser response");
    return reply.value;
  } catch (cause) {
    if (cause instanceof ConvertError || cause instanceof GroveIndexError) throw cause;
    throw new GroveIndexError("decode_failed", "Conversion sandbox failed", { cause });
  }
}
export function detectInSandbox(bytes: Uint8Array, name: string) {
  return parse<string>(bytes, { op: "detect", name });
}
export function readTextInSandbox(name: string, bytes: Uint8Array, mediaType: string) {
  return parse<CanonicalDocument>(bytes, { op: "text", name, mediaType });
}
export function estimateInSandbox(bytes: Uint8Array, name: string, converter: string) {
  return parse<Estimate>(bytes, { op: "estimate", name, converter });
}
export async function convertInSandbox(
  bytes: Uint8Array,
  name: string,
  converter: string,
): Promise<DocumentWithAssets> {
  const { document, assets } = await parse<{
    document: CanonicalDocument;
    assets: [string, string][];
  }>(bytes, { op: "convert", name, converter });
  const result = new Map<string, Uint8Array>();
  for (const [hash, encoded] of assets) {
    const data = Buffer.from(encoded, "base64");
    if (createHash("sha256").update(data).digest("hex") !== hash)
      throw new GroveIndexError("decode_failed", "Invalid conversion asset");
    result.set(hash, data);
  }
  return { document, assets: result };
}
