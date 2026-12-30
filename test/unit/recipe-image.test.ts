import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { imageProblem, NEEDS } from "../../deploy/cloudflare/image.ts";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

const docker = join(import.meta.dirname, "../../deploy/docker");
const digest = `sha256:${"a".repeat(64)}`;
const older = ["0.7.2", `0.7.2@${digest}`, `0.10.0-slim@${digest}`].map(
  (tag) => `ghcr.io/clockgrove/groveindex:${tag}`,
);
const taken = [
  `ghcr.io/clockgrove/groveindex:${NEEDS}-slim@${digest}`,
  "ghcr.io/clockgrove/groveindex:10.0.0",
  `ghcr.io/clockgrove/groveindex:trial-0123456789ab@${digest}`,
  `ghcr.io/clockgrove/groveindex@${digest}`,
  "groveindex:built-slim",
];

test("a deploy to Cloudflare stops when an image is older than the template needs", async () => {
  const dockerfile = (image: string) =>
    `FROM ${image} AS full\nFROM ${taken[0]} AS slim\nFROM full\n`;
  for (const image of older)
    assert.match(imageProblem(dockerfile(image))!, new RegExp(`needs ${NEEDS} or later`));
  for (const image of taken) assert.equal(imageProblem(dockerfile(image)), undefined, image);
});

test("a Docker host starts no image that is older than the recipe needs, and update.sh changes nothing", {
  skip: process.platform === "win32" && "needs a shell",
}, async (t) => {
  const start = (image: string) =>
    spawnSync("sh", [join(docker, "image.sh"), image, "echo", "started"], { encoding: "utf8" });
  for (const image of older) {
    const { status, stdout, stderr } = start(image);
    assert.deepEqual([status, stdout], [1, ""], image);
    assert.match(stderr, new RegExp(`needs ${NEEDS} or later`));
  }
  for (const image of taken) assert.equal(start(image).stdout, "started\n", image);

  // The one command that update.sh gives Docker before it stops.
  const dir = await tempDir("recipe");
  cleanupLast(t, dir);
  for (const file of ["image.sh", "update.sh"]) await cp(join(docker, file), join(dir, file));
  const [log, program] = [join(dir, "log"), join(dir, "docker")];
  await writeFile(program, `#!/bin/sh\necho "$*" >> ${log}\necho caddy:2\necho ${older[0]}\n`);
  await chmod(program, 0o755);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  assert.equal(spawnSync(join(dir, "update.sh"), { env }).status, 1);
  assert.equal(await readFile(log, "utf8"), "compose --profile update config --images\n");
});
