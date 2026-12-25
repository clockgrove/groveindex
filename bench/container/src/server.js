/** A Worker that runs the server as it is, with a server the bench can also kill and ask about. */
import { FILES, failures, MACHINE, work } from "./ask.ts";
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

  /** What a script finds in the server's log. Rejects when the log cannot be read. */
  async logged(script) {
    const process = await this.ctx.container.exec(["sh", "-c", script]);
    const { stdout, stderr, exitCode } = await process.output();
    const [found, why] = [stdout, stderr].map((text) => new TextDecoder().decode(text).trim());
    if (exitCode !== 0)
      throw new Error(`The server's log was not read (exit code ${exitCode}): ${why}`);
    return found;
  }

  /** The last requests that failed, as the server logged them: request, id and reason. */
  failures() {
    return this.logged(failures());
  }

  /** What the server logged of its upkeeps and of its publishes that took long. */
  work() {
    return this.logged(work());
  }

  /** The index folder's files, newest first, how many data files each table has, and those the newest version of a table names in vain. */
  async files() {
    const process = await this.ctx.container.exec(["sh", "-c", FILES], { stderr: "ignore" });
    return new TextDecoder().decode((await process.output()).stdout).trim();
  }

  /** Ends the server's process at once, as when it crashes. */
  kill() {
    this.ctx.container.signal(9);
  }

  /** Deletes the newest data file of the documents table, and answers its name. */
  async damage() {
    const script = `cd /data && file=$(ls -t documents_*.lance/data/* | head -1) && rm "$file" && echo "$file"`;
    const process = await this.ctx.container.exec(["sh", "-c", script], { stderr: "ignore" });
    const file = new TextDecoder().decode((await process.output()).stdout).trim();
    if (!file) throw new Error("No data file was deleted.");
    return file;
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

  /** Where the Container runs, what it has of processors, memory and disk, what other machines took of the processors, and its server's age. */
  async machine() {
    const process = await this.ctx.container.exec(["sh", "-c", MACHINE], { stderr: "ignore" });
    const { stdout } = await process.output();
    return new TextDecoder().decode(stdout).trim().replaceAll("\n", ", ");
  }
}
