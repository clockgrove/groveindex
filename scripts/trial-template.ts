/**
 * The trial of the Deploy to Cloudflare button before a release, for the Server image workflow:
 *
 * `node scripts/trial-template.ts <full image> <slim image> [--push]` names the two trial images in
 * the Cloudflare template of this checkout. With `--push` it commits that to the branch
 * `button-trial`, pushes it and prints the button's address.
 *
 * `node scripts/trial-template.ts --remove` deletes that branch, and every image of the package
 * whose tags all begin with `trial-`. It needs `GH_TOKEN`.
 *
 * An image is `ghcr.io/clockgrove/groveindex:trial-<commit>[-slim]@sha256:<digest>`: anything else
 * is refused, so that a trial never names or deletes a release.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const PACKAGE = "ghcr.io/clockgrove/groveindex";
const REPOSITORY = "clockgrove/groveindex";
export const BRANCH = "button-trial";
const TRIAL = /^trial-[0-9a-f]{12}(-slim)?$/;

/** The template's Dockerfile with the two trial images in place of the published ones. */
export function named(dockerfile: string, full: string, slim: string): string {
  for (const [image, kind] of [
    [full, ""],
    [slim, "-slim"],
  ] as const) {
    const [, tag] = new RegExp(`^${PACKAGE}:([^@]+)@sha256:[0-9a-f]{64}$`).exec(image) ?? [];
    if (!tag || !TRIAL.test(tag) || tag.endsWith("-slim") !== (kind === "-slim"))
      throw new Error(`Not a trial image${kind}: ${image}`);
  }
  const lines = { full: `FROM ${full} AS full`, slim: `FROM ${slim} AS slim` };
  const edited = dockerfile
    .replace(/^FROM ghcr\.io\/\S+ AS full$/m, lines.full)
    .replace(/^FROM ghcr\.io\/\S+ AS slim$/m, lines.slim);
  for (const line of Object.values(lines))
    if (!edited.split("\n").includes(line)) throw new Error("The Dockerfile names no such image.");
  return edited;
}

/** The versions of the package that only a trial made: those whose tags all begin with `trial-`. */
export function trialVersions(versions: { id: number; tags: string[] }[]): number[] {
  return versions
    .filter(({ tags }) => tags.length > 0 && tags.every((tag) => TRIAL.test(tag)))
    .map(({ id }) => id);
}

const run = (command: string, ...args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });

function remove() {
  try {
    run("gh", "api", "-X", "DELETE", `repos/${REPOSITORY}/git/refs/heads/${BRANCH}`);
    console.log(`Deleted the branch ${BRANCH}.`);
  } catch {
    console.log(`No branch ${BRANCH} to delete.`);
  }
  const versions = `orgs/clockgrove/packages/container/groveindex/versions`;
  const listed = run(
    "gh",
    "api",
    "--paginate",
    versions,
    "--jq",
    ".[] | [.id, .metadata.container.tags]",
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as [number, string[]])
    .map(([id, tags]) => ({ id, tags }));
  for (const id of trialVersions(listed)) {
    run("gh", "api", "-X", "DELETE", `${versions}/${id}`);
    console.log(
      `Deleted the image ${listed.find((version) => version.id === id)!.tags.join(", ")}.`,
    );
  }
}

function main(args: string[]) {
  if (args[0] === "--remove") return remove();
  const [full, slim, push] = args;
  if (!full || !slim) throw new Error("Give the full image and the slim one.");
  const path = fileURLToPath(new URL("../deploy/cloudflare/Dockerfile", import.meta.url));
  writeFileSync(path, named(readFileSync(path, "utf8"), full, slim));
  if (push !== "--push") return;
  run("git", "switch", "--create", BRANCH);
  run("git", "config", "user.name", "github-actions[bot]");
  run("git", "config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
  run("git", "commit", "--all", "--message", "Name the trial images in the Cloudflare template");
  run("git", "push", "origin", BRANCH);
  console.log(
    `The branch ${BRANCH} names ${full} and ${slim}. The button: https://deploy.workers.cloudflare.com/?url=https://github.com/${REPOSITORY}/tree/${BRANCH}/deploy/cloudflare`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
