/**
 * Proves deploy/docker/update.sh on the running recipe: `node scripts/prove-update.ts <url> <key>
 * <image> <broken image>`. Searches and saves go on while it updates to the image, and then to the
 * broken one, which never becomes ready. No request may fail and no save may be lost.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { GroveIndexClient } from "../src/client.ts";
import { startTraffic } from "./traffic.ts";

const [url, key, image, broken] = process.argv.slice(2) as [string, string, string, string];
const recipe = join(import.meta.dirname, "../deploy/docker");

function docker(...args: string[]) {
  const { status, stdout, stderr } = spawnSync("docker", args, { cwd: recipe, encoding: "utf8" });
  assert.equal(status, 0, stderr);
  return stdout.trim();
}
/** The server's container and image, when it is the only one that runs. */
function server() {
  const ids = ["groveindex", "groveindex-next"].flatMap((name) =>
    docker("compose", "--profile", "update", "ps", "--all", "--quiet", name)
      .split("\n")
      .filter(Boolean),
  );
  assert.equal(ids.length, 1, "one server is left");
  return { id: ids[0], image: docker("inspect", "--format", "{{.Config.Image}}", ids[0]!) };
}

async function update(to: string, env: NodeJS.ProcessEnv = {}) {
  const traffic = await startTraffic(new GroveIndexClient({ url, key, retries: 0 }));
  await traffic.queueJob();
  const began = performance.now();
  const child = spawn(join(recipe, "update.sh"), {
    env: { ...process.env, GROVEINDEX_IMAGE: to, ...env },
    stdio: "inherit",
  });
  const [code] = await once(child, "close");
  const seconds = ((performance.now() - began) / 1000).toFixed(1);
  console.log(`${to}: exit ${code} after ${seconds} s; ${await traffic.stop()}`);
  return code;
}

const before = server();
assert.equal(await update(image), 0);
const after = server();
assert.notEqual(after.id, before.id);
assert.equal(after.image, image);
assert.notEqual(await update(broken, { GROVEINDEX_START_PERIOD: "5s" }), 0);
assert.deepEqual(server(), after);
