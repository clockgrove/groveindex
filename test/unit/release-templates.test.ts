import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const root = join(import.meta.dirname, "../..");

test("the templates the Release workflow edits are committed and name an image where it looks", () => {
  const edits = [
    ["deploy/cloudflare/Dockerfile", /^FROM ghcr\.io\/\S+ AS full$/m],
    ["deploy/cloudflare/Dockerfile", /^FROM ghcr\.io\/\S+ AS slim$/m],
    ["deploy/docker/.env.example", /^GROVEINDEX_IMAGE=ghcr\.io\/\S+$/m],
    ["deploy/docker/.env.example", /^#GROVEINDEX_IMAGE=ghcr\.io\/\S+-slim\S*$/m],
  ] as const;
  const workflow = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  for (const [path, line] of edits) {
    assert.ok(workflow.includes(path), path);
    // Fails for a file that is ignored or was never added.
    execFileSync("git", ["ls-files", "--error-unmatch", path], { cwd: root, stdio: "pipe" });
    assert.match(readFileSync(join(root, path), "utf8"), line);
  }
});
