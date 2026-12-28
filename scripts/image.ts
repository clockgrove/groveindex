/**
 * Builds the server's images: `node scripts/image.ts [full|slim|text] [--tarball <file>] [docker build
 * flags]`. Without a tarball it packs this checkout. The tags are the version, and the version with
 * `-slim` or `-text`. Each image is also `groveindex:built`, with the same ending: the recipes take that name
 * from a checkout whose version they would refuse, as it is that of the release before.
 */
import { spawnSync } from "node:child_process";
import { copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const args = process.argv.slice(2);
const targets = ["full", "slim", "text"].includes(args[0]!)
  ? [args.shift()!]
  : ["slim", "text", "full"];
const at = args.indexOf("--tarball");
const [, tarball] = at < 0 ? [] : args.splice(at, 2);

function run(command: string, ...rest: string[]) {
  const { status } = spawnSync(command, rest, { cwd: root, stdio: "inherit" });
  if (status !== 0) throw new Error(`${command} ${rest[0]} failed.`);
}

const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const context = await mkdtemp(join(tmpdir(), "groveindex-image-"));
try {
  if (tarball) await copyFile(tarball, join(context, "groveindex.tgz"));
  else {
    run("corepack", "pnpm", "pack", "--pack-destination", context);
    const [packed] = await readdir(context);
    await copyFile(join(context, packed!), join(context, "groveindex.tgz"));
  }
  // The versions the tests ran with.
  const packages = Object.keys(manifest.peerDependencies).map(
    (name) => `${name}@${manifest.devDependencies[name]}`,
  );
  for (const target of targets) {
    const suffix = target === "full" ? "" : `-${target}`;
    const tag = `ghcr.io/clockgrove/groveindex:${manifest.version}${suffix}`;
    const file = join(root, "deploy/image/Dockerfile");
    const packagesArg = `PACKAGES=${packages.join(" ")}`;
    run(
      "docker",
      ...["build", "--file", file, "--target", target],
      ...["--tag", tag, "--tag", `groveindex:built${suffix}`],
      ...["--build-arg", packagesArg, ...args, context],
    );
    run("python3", join(root, "scripts/image-layers.py"), tag);
  }
} finally {
  await rm(context, { recursive: true, force: true });
}
