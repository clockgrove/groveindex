/** A Worker that runs the server as it is, with a server the bench can also kill and ask about. */
import worker, { GroveIndexRouter as Router, GroveIndexServer as Server } from "./index.ts";

export default worker;

export class GroveIndexRouter extends Router {
  route() {
    return this.ctx.storage.kv.get("route");
  }

  /** Ends this object's memory, as Cloudflare may at any moment. */
  lose() {
    this.ctx.abort("Lost by the bench.");
  }
}

export class GroveIndexServer extends Server {
  /** When this object's memory began: a deploy begins it anew. */
  born = Date.now();

  /** Starts the server with its log also kept in a file. */
  constructor(ctx, env) {
    const { container } = ctx;
    const start = container.start.bind(container);
    const script = `mkfifo /tmp/out
      tee /tmp/server.log < /tmp/out &
      exec gidx serve > /tmp/out`;
    Object.defineProperty(container, "start", {
      value: (options) => start({ ...options, entrypoint: ["sh", "-c", script] }),
    });
    super(ctx, env);
  }

  /** The last requests that failed, as the server logged them: request, id and reason. */
  async failures() {
    const command = ["sh", "-c", "grep '\"failure\":' /tmp/server.log | tail -n 5"];
    const process = await this.ctx.container.exec(command, { stderr: "ignore" });
    return new TextDecoder().decode((await process.output()).stdout).trim();
  }

  /** Ends the server's process at once, as when it crashes. */
  kill() {
    this.ctx.container.signal(9);
  }

  /** Counts the alarm's looks. */
  async alarm() {
    const { kv } = this.ctx.storage;
    kv.put("looks", (kv.get("looks") ?? 0) + 1);
    await super.alarm();
  }

  state() {
    const { kv } = this.ctx.storage;
    return {
      running: this.ctx.container.running,
      born: this.born,
      looks: kv.get("looks") ?? 0,
      ...kv.get("start"),
    };
  }

  /** Where the Container runs, what it has of processors, memory and disk, and its server's age. */
  async machine() {
    const script = `cat /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n' | grep -E '^CLOUDFLARE_(REGION|LOCATION)=' | sort -u
      echo "processors $(nproc)"
      awk '/MemTotal/ { print "memory " int($2 / 1024) " MiB" }' /proc/meminfo
      df -Pm /data | awk 'NR == 2 { print "disk " $2 " MiB, free " $4 " MiB" }'
      echo "index $(du -sm /data 2>/dev/null | cut -f1) MiB"
      for p in $(grep -la 'gid[x]' /proc/[0-9]*/cmdline); do
        awk -v up="$(cut -d. -f1 /proc/uptime)" '{ print "server up " up - int($22 / 100) " s" }' "\${p%cmdline}stat"
      done 2>/dev/null | sort -k3 -n | tail -1`;
    const process = await this.ctx.container.exec(["sh", "-c", script], { stderr: "ignore" });
    const { stdout } = await process.output();
    return new TextDecoder().decode(stdout).trim().replaceAll("\n", ", ");
  }
}
