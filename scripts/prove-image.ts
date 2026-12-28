/**
 * Proves a built image serves, restricted as deploy/docker restricts it: `node
 * scripts/prove-image.ts <full|slim|text> [--compare]`. It prints the image's size, start time and memory. The slim
 * image has no model, so it runs on the scripted embedder and must refuse to start without one.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createKey } from "../src/keys.ts";
import { proveText } from "./text-containers.ts";

const slim = process.argv[2] === "slim";
const root = join(import.meta.dirname, "..");
const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const tag = `ghcr.io/clockgrove/groveindex:${version}${slim ? "-slim" : ""}`;

function docker(...args: string[]) {
  const { status, stdout, stderr } = spawnSync("docker", args, { encoding: "utf8" });
  return { status, stdout: stdout.trim(), stderr };
}

if (process.argv[2] === "text") {
  proveText(tag + "-text", process.argv.includes("--compare"));
  process.exit(0);
}

if (slim) {
  const refused = docker("run", "--rm", tag);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /GROVEINDEX_EMBEDDER_KEY/);
}

const { secret, entry } = createKey({ scope: "write", label: "prove" });
const started = docker(
  ...["run", "--detach", "--init", "--publish", "127.0.0.1::7700"],
  // The index's volume is the only other place the server can write to.
  ...["--read-only", "--tmpfs", "/tmp"],
  ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges:true"],
  ...["seccomp", "systempaths"].flatMap((s) => ["--security-opt", `${s}=unconfined`]),
  ...["--security-opt", `apparmor=${process.env.GROVEINDEX_APPARMOR || "unconfined"}`],
  ...["--env", `GROVEINDEX_CONFIG_JSON=${JSON.stringify({ keys: [entry] })}`],
  ...(slim ? ["--env", "GROVEINDEX_EMBEDDER=scripted"] : []),
  // Opened at the start, with packages that nothing else in the server loads.
  ...["--env", "GROVEINDEX_BLOB_SOURCE=s3://media", "--env", "GROVEINDEX_BLOB_REGION=auto"],
  ...["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"].flatMap((name) => ["--env", `${name}=prove`]),
  tag,
);
assert.equal(started.status, 0, started.stderr);
const server = started.stdout;
try {
  const address = docker("port", server, "7700").stdout.split("\n")[0];
  const written = docker("exec", server, "touch", "/home/groveindex/written");
  assert.match(written.stderr, /Read-only file system/);
  const proof = [join(root, "scripts/prove-server.ts"), `http://${address}`, secret];
  let { status } = spawnSync(process.execPath, proof, { stdio: "inherit" });
  if (status === 0) {
    const dist = "/opt/groveindex/node_modules/@clockgrove/groveindex/dist";
    const node = ["node", "--input-type=module-typescript", "-", dist];
    ({ status } = spawnSync("docker", ["exec", "--interactive", server, ...node], {
      input: readFileSync(join(root, "scripts/prove-media.ts")),
      stdio: ["pipe", "inherit", "inherit"],
    }));
  }
  if (status !== 0) {
    // The parser sandbox's own steps, to show which one the host refuses.
    const sandbox = "unshare --user --map-current-user --net bwrap --unshare-user --disable-userns";
    const tried = docker(
      ...["exec", server, "sh", "-c"],
      `cat /proc/self/attr/current; ${sandbox} --unshare-pid --cap-drop ALL --ro-bind / / true`,
    );
    console.error(`sandbox: exit ${tried.status}\n${tried.stdout}\n${tried.stderr}`);
    throw new Error(docker("logs", server).stderr);
  }
  console.log(
    `memory ${docker("stats", "--no-stream", "--format", "{{.MemUsage}}", server).stdout}`,
  );
  console.log(docker("image", "ls", "--format", "{{.Repository}}:{{.Tag}} {{.Size}}", tag).stdout);
} finally {
  docker("rm", "--force", "--volumes", server);
}
