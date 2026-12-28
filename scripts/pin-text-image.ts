/** Release supplies the registry digest. Leave the selected image alone in both recipes. */
import { readFileSync, writeFileSync } from "node:fs";

export function pinTextImage(dockerfile: string, env: string, version: string, digest: string) {
  if (!/^\d+\.\d+\.\d+(-rc\.\d+)?$/.test(version) || !/^sha256:[a-f0-9]{64}$/.test(digest))
    throw new Error("Invalid text release version or digest");
  const image = `ghcr.io/clockgrove/groveindex:${version}-text@${digest}`;
  const from = `FROM ${image} AS text`;
  const setting = `# GROVEINDEX_IMAGE=${image}`;
  const cloudflare = dockerfile.replace(/^#? ?FROM ghcr\.io\/\S+ AS text$/m, from);
  const docker = env.replace(/^# GROVEINDEX_IMAGE=.*$/m, setting);
  if (!cloudflare.split("\n").includes(from) || !docker.split("\n").includes(setting))
    throw new Error("Missing text image in a deployment recipe");
  return { cloudflare, docker };
}

if (import.meta.main) {
  const [version, digest] = process.argv.slice(2);
  const cf = "deploy/cloudflare/Dockerfile";
  const env = "deploy/docker/.env.example";
  const pins = pinTextImage(readFileSync(cf, "utf8"), readFileSync(env, "utf8"), version!, digest!);
  writeFileSync(cf, pins.cloudflare);
  writeFileSync(env, pins.docker);
}
