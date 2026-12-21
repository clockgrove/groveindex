import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { GroveIndexError } from "./errors.ts";

const requests = new AsyncLocalStorage<boolean>();

export function inServer(): boolean {
  return requests.getStore() === true;
}

export function serverScope<T>(fn: () => T): T {
  return requests.run(true, fn);
}

interface Options {
  stdin?: Uint8Array;
  timeoutMs?: number;
  memoryBytes?: number;
  input?: Uint8Array;
  outputDir?: string;
}

const MiB = 1024 * 1024;

function failure(reason: string, cause?: unknown) {
  return new GroveIndexError("decode_failed", `Parser sandbox: ${reason}`, {
    details: { reason },
    cause,
  });
}

/** The parent supplies a trusted binary, input bytes and optionally an empty private frame directory. */
export async function runSandbox(command: string, args: string[], options: Options = {}) {
  if (process.platform !== "linux" || !process.getuid?.()) {
    throw failure("requires a non-root Linux user");
  }
  const memory = options.memoryBytes ?? 2048 * MiB;
  let dir: string | undefined;
  try {
    const mounts: string[] = [];
    if (options.input !== undefined) {
      dir = await mkdtemp(join(tmpdir(), "groveindex-parser-"));
      const input = join(dir, "input");
      await writeFile(input, options.input, { mode: 0o600 });
      mounts.push("--ro-bind", input, "/input.mp4");
    }
    if (options.outputDir) mounts.push("--bind", options.outputDir, "/frames");
    // unshare leaves even loopback down. The nested user namespace prevents
    // the parser from acquiring capabilities in the network namespace.
    const argv = [
      `--as=${memory}:${memory}`,
      "--core=0:0",
      "--",
      "/usr/bin/unshare",
      "--user",
      "--map-current-user",
      "--net",
      "/usr/bin/bwrap",
      "--unshare-user",
      "--disable-userns",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--die-with-parent",
      "--new-session",
      "--cap-drop",
      "ALL",
      "--clearenv",
      "--ro-bind",
      "/usr/lib",
      "/usr/lib",
      "--ro-bind-try",
      "/usr/lib64",
      "/usr/lib64",
      "--symlink",
      "usr/lib",
      "lib",
      "--symlink",
      "usr/lib64",
      "lib64",
      "--ro-bind",
      "/usr/bin/env",
      "/env",
      "--ro-bind",
      resolve(command),
      "/parser",
      "--dev",
      "/dev",
      "--size",
      String(64 * MiB),
      "--tmpfs",
      "/tmp",
      "--chdir",
      "/tmp",
      ...mounts,
      "--remount-ro",
      "/",
      // Bubblewrap adds PWD after --clearenv.
      "--",
      "/env",
      "-i",
      "/parser",
      ...args,
    ];
    return await execute(argv, options);
  } catch (cause) {
    if (cause instanceof GroveIndexError) throw cause;
    throw failure("could not start", cause);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

function execute(argv: string[], options: Options) {
  return new Promise<{ code: number; stdout: Uint8Array; stderr: string }>((accept, reject) => {
    const child = spawn("/usr/bin/prlimit", argv, { env: {}, stdio: "pipe" });
    let stopped: GroveIndexError | undefined;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = failure(reason);
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("timed out"), options.timeoutMs ?? 600_000);
    function collect(stream: NodeJS.ReadableStream, limit: number) {
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        if (stopped) return;
        limit -= chunk.length;
        if (limit < 0) stop("output limit exceeded");
        else chunks.push(chunk);
      });
      stream.on("error", () => stop("pipe failed"));
      return () => Buffer.concat(chunks);
    }
    const output = collect(child.stdout, 512 * MiB);
    const diagnostics = collect(child.stderr, 16 * MiB);
    child.on("error", (cause) => {
      stopped ??= failure("could not start", cause);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (stopped) return reject(stopped);
      if (code === null || code >= 128) return reject(failure(`terminated (${signal ?? code})`));
      const stderr = diagnostics().toString("utf8");
      if (code && /^(prlimit|unshare|bwrap|\/env):/.test(stderr)) {
        return reject(failure("could not start", stderr));
      }
      accept({ code, stdout: output(), stderr });
    });
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin);
  });
}
