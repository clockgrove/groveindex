/**
 * The bench's server in Docker on this machine, for an index that no size of Cloudflare's holds. It
 * has the processors and memory of the size asked for, the settings of the Cloudflare template, and
 * this machine's disk. The caller's Worker runs in this process.
 */
import { execFile } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { FILES, MACHINE } from "./src/ask.ts";
import worker, { type DriverEnv } from "./src/index.ts";
import type { SizeInNumbers } from "./size.ts";

/** What `docker run` gets. The sandbox that parses files needs the last options, as in deploy/docker. */
export const runArgs = (o: { name: string; image: string; size: SizeInNumbers; env: string }) => [
  "run",
  "--detach",
  "--init",
  ...["--name", o.name],
  ...["--cpus", String(o.size.vcpu)],
  // Without swap, as in Cloudflare's containers.
  ...["--memory", `${o.size.memoryMib}m`, "--memory-swap", `${o.size.memoryMib}m`],
  ...["--volume", `${o.name}:/data`],
  ...["--env-file", o.env],
  ...["--publish", "127.0.0.1::7700"],
  ...["--cap-drop", "ALL"],
  ...["--security-opt", "no-new-privileges:true"],
  ...["--security-opt", "seccomp=unconfined"],
  ...["--security-opt", "apparmor=unconfined"],
  ...["--security-opt", "systempaths=unconfined"],
  o.image,
];

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (await run("docker", args, { maxBuffer: 256 * 2 ** 20 })).stdout.trim();

export class ServerHere {
  private readonly name: string;
  private readonly dir: string;
  private args: string[] = [];
  private url = "";

  /** `dir` holds the server's settings while it runs. */
  constructor(name: string, dir: string) {
    this.name = name;
    this.dir = dir;
  }

  async start(o: { image: string; size: SizeInNumbers; settings: [string, string][] }) {
    const env = join(this.dir, "server.env");
    const lines = o.settings.map(([name, value]) => `${name}=${value}\n`);
    await writeFile(env, lines.join(""), { mode: 0o600 });
    await this.remove();
    this.args = runArgs({ name: this.name, image: o.image, size: o.size, env });
    await this.begin();
  }

  private async begin() {
    await docker(...this.args);
    this.url = `http://${(await docker("port", this.name, "7700/tcp")).split("\n")[0]}`;
  }

  /** Ends the server at once and starts it on an empty disk, as when Cloudflare replaces it. */
  async kill() {
    await this.remove();
    await this.begin();
  }

  async remove() {
    await docker("rm", "--force", this.name).catch(() => {});
    await docker("volume", "rm", "--force", this.name).catch(() => {});
  }

  /** Removes the server and its settings. */
  async end() {
    await this.remove();
    await rm(join(this.dir, "server.env"), { force: true });
  }

  /** Answers as the caller's Worker does when it is deployed. */
  worker(keys: Omit<DriverEnv, "API" | "GROVEINDEX_SERVER" | "GROVEINDEX_ROUTER">): typeof fetch {
    const ask = (script: string) => docker("exec", this.name, "sh", "-c", script);
    const env: DriverEnv = {
      ...keys,
      API: {
        fetch: (input, init) => {
          const { pathname, search } = new URL(String(input));
          // Node wants this of a body that is a stream.
          return fetch(`${this.url}${pathname}${search}`, {
            ...init,
            duplex: "half",
          } as RequestInit);
        },
      },
      GROVEINDEX_SERVER: {
        getByName: () => ({
          state: async () => ({
            running: await docker("inspect", "-f", "{{.State.Running}}", this.name),
          }),
          machine: async () => (await ask(MACHINE)).replaceAll("\n", ", "),
          failures: async () =>
            (await docker("logs", this.name))
              .split("\n")
              .filter((line) => line.includes('"failure":'))
              .slice(-5)
              .join("\n"),
          work: async () =>
            (await docker("logs", this.name))
              .split("\n")
              .filter((line) => /"event":"(upkeep|publish)"/.test(line))
              .join("\n"),
          files: () => ask(FILES),
          kill: () => this.kill(),
          damage: async () => {
            throw new Error("Only a deployed server is damaged.");
          },
        }),
      },
      GROVEINDEX_ROUTER: {
        getByName: () => ({
          serving: async () => "here",
          route: async () => undefined,
          lose: async () => {},
        }),
      },
    };
    return (input, init) =>
      worker.fetch(new Request(input, { ...init, duplex: "half" } as RequestInit), env);
  }
}
