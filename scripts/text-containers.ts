import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createKey } from "../src/keys.ts";

function docker(args: string[], input?: string) {
  const result = spawnSync("docker", args, { encoding: "utf8", input, timeout: 420_000 });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout.trim();
}

export function proveText(tag: string, compare: boolean) {
  const { secret, entry } = createKey({ scope: "write", label: "proof" });
  const proof = readFileSync(new URL("prove-text.ts", import.meta.url), "utf8");
  const full = tag.replace(/-text$/, "");
  function run(image: string, volume: string, reopen: boolean) {
    const server = docker([
      "run",
      "--detach",
      "--init",
      "--network=none",
      "--read-only",
      "--tmpfs",
      "/tmp",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--security-opt",
      "seccomp=unconfined",
      "--security-opt",
      "systempaths=unconfined",
      "--security-opt",
      `apparmor=${process.env.GROVEINDEX_APPARMOR || "unconfined"}`,
      "--volume",
      volume + ":/data",
      "--env",
      `GROVEINDEX_CONFIG_JSON=${JSON.stringify({ keys: [entry] })}`,
      ...(image === full ? ["--env", "GROVEINDEX_RERANKER=bundled"] : []),
      image,
    ]);
    try {
      const result = docker(
        [
          "exec",
          "--interactive",
          "--env",
          `PROOF_KEY=${secret}`,
          server,
          "node",
          "--input-type=module-typescript",
          "-",
          reopen ? "reopen" : "create",
        ],
        proof,
      );
      console.log(image, reopen ? "reopened" : "created", result);
      return JSON.parse(result);
    } finally {
      docker(["stop", "--timeout", "60", server]);
      docker(["rm", server]);
    }
  }
  let baseline;
  for (const first of compare ? [tag, full] : [tag]) {
    const volume = docker(["volume", "create"]);
    try {
      const answers = run(first, volume, false);
      if (baseline) assert.deepEqual(answers, baseline);
      baseline = answers;
      if (compare) assert.deepEqual(run(first === tag ? full : tag, volume, true), answers);
    } finally {
      docker(["volume", "rm", volume]);
    }
  }
}
