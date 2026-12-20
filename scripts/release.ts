import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const STORE = "@clockgrove/groveindex-store";

export interface ReleaseOptions {
  root: string;
  dryRun: boolean;
  run: (command: string, args: string[], cwd: string) => Promise<void>;
}

interface Manifest {
  name?: string;
  version?: string;
  private?: boolean;
  dependencies?: Record<string, string>;
}

async function manifest(dir: string): Promise<Manifest> {
  return JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
}

/** Publishes the store package, then the root package, at one version. Checks everything first. */
export async function release(options: ReleaseOptions): Promise<void> {
  const storeDir = join(options.root, "packages", "groveindex-store");
  const store = await manifest(storeDir);
  const root = await manifest(options.root);
  if (root.version !== store.version) {
    throw new Error(
      `versions differ: ${root.name} is ${root.version}, ${STORE} is ${store.version}; set the same version in both`,
    );
  }
  const dependency = root.dependencies?.[STORE];
  if (dependency !== "workspace:*") {
    throw new Error(
      `${root.name} must depend on ${STORE} as "workspace:*", found ${JSON.stringify(dependency)}`,
    );
  }
  for (const [name, pkg] of [
    [root.name, root],
    [STORE, store],
  ] as const) {
    if (pkg.private === true) {
      throw new Error(`${name} is private; lift "private" in its package.json to publish`);
    }
  }
  const args = ["publish", "--access", "public", ...(options.dryRun ? ["--dry-run"] : [])];
  for (const dir of [storeDir, options.root]) await options.run("pnpm", args, dir);
}

if (import.meta.main) {
  const root = join(import.meta.dirname, "..");
  const dryRun = process.argv.includes("--dry-run");
  const exec = promisify(execFile);
  try {
    await release({
      root,
      dryRun,
      run: async (command, args, cwd) => {
        console.log(`${cwd}: ${command} ${args.join(" ")}`);
        const child = exec(command, args, { cwd, shell: process.platform === "win32" });
        child.child.stdout?.pipe(process.stdout);
        child.child.stderr?.pipe(process.stderr);
        await child;
      },
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
}
