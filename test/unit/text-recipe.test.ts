import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { imageProblem, NEEDS, selectedImage } from "../../deploy/cloudflare/image.ts";

test("both recipes check explicit text tags even with digest pins", () => {
  const dockerfile = readFileSync("deploy/cloudflare/Dockerfile", "utf8");
  const env = readFileSync("deploy/docker/.env.example", "utf8");
  assert.match(
    dockerfile,
    /^FROM ghcr\.io\/clockgrove\/groveindex:\S+-text(@sha256:[a-f0-9]{64})? AS text$/m,
  );
  assert.match(
    env,
    /^# GROVEINDEX_IMAGE=ghcr\.io\/clockgrove\/groveindex:\S+-text(@sha256:[a-f0-9]{64})?$/m,
  );
  assert.equal(dockerfile.trim().split("\n").at(-1), "FROM full");
  assert.match(
    env,
    /^GROVEINDEX_IMAGE=ghcr\.io\/clockgrove\/groveindex:\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/m,
  );
  assert.equal(selectedImage(dockerfile), "full");
  assert.equal(selectedImage(dockerfile, "hosted"), "slim");
  assert.equal(selectedImage(dockerfile, "hosted", "siglip2"), "full");
  assert.equal(selectedImage(dockerfile.replace(/^FROM full$/m, "FROM text")), "text");
  for (const suffix of ["", `@sha256:${"f".repeat(64)}`])
    for (const version of ["0.1.0", NEEDS]) {
      const image = `ghcr.io/clockgrove/groveindex:${version}-text${suffix}`;
      const accepted = version === NEEDS;
      assert.equal(imageProblem(`FROM ${image} AS text\nFROM text`) === undefined, accepted);
      if (process.platform !== "win32")
        assert.equal(spawnSync("sh", ["deploy/docker/image.sh", image]).status, accepted ? 0 : 1);
    }
});
