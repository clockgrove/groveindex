import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Writable } from "node:stream";
import { GroveIndexError } from "./errors.ts";
import { guardReady, memoryGuard } from "./memory-guard.ts";

const requests = new AsyncLocalStorage<boolean>();

export function inServer(): boolean {
  return requests.getStore() === true;
}

export function serverScope<T>(fn: () => T): T {
  return requests.run(true, fn);
}

const loader =
  process.arch === "x64" ? "/lib64/ld-linux-x86-64.so.2" : "/lib/ld-linux-aarch64.so.1";

/** Ask the same loader used in the sandbox to verify dynamic linkage without running the parser. */
export function canLoadParser(path: string): boolean {
  if (process.platform !== "linux" || (process.arch !== "x64" && process.arch !== "arm64"))
    return false;
  const result = spawnSync(loader, ["--verify", resolve(path)], {
    env: {},
    stdio: "ignore",
    timeout: 2000,
    killSignal: "SIGKILL",
  });
  return result.status === 0 && !result.error;
}

interface Options {
  stdin?: Uint8Array;
  timeoutMs?: number;
  input?: Uint8Array;
  outputDir?: string;
}

const MiB = 1024 * 1024;
const memory = 2048 * MiB;

// RLIMIT_AS bounds total address space but returns a catchable ENOMEM. Kill
// the process at syscall entry for a mapping larger than the entire budget.
function memoryFilter() {
  const abi =
    process.arch === "x64"
      ? { arch: 0xc000003e, mmap: 9, mremap: 25 }
      : process.arch === "arm64"
        ? { arch: 0xc00000b7, mmap: 222, mremap: 216 }
        : undefined;
  if (!abi) throw failure("unsupported Linux architecture");

  // Linux seccomp_data offsets: nr = 0, arch = 4, args[n] = 16 + 8*n.
  // Each classic BPF instruction is { u16 code, u8 jt, u8 jf, u32 k }.
  function instruction(code: number, yes: number, no: number, value: number) {
    const bytes = Buffer.alloc(8);
    bytes.writeUInt16LE(code);
    bytes.writeUInt8(yes, 2);
    bytes.writeUInt8(no, 3);
    bytes.writeUInt32LE(value, 4);
    return bytes;
  }
  const load = (offset: number) => instruction(0x20, 0, 0, offset);
  const equal = (value: number, yes: number, no: number) => instruction(0x15, yes, no, value);
  const greater = (value: number, yes: number) => instruction(0x25, yes, 0, value);
  const kill = instruction(0x06, 0, 0, 0x80000000);
  const allow = instruction(0x06, 0, 0, 0x7fff0000);
  const checkLength = (offset: number) => [
    load(offset + 4),
    greater(0, 3),
    load(offset),
    greater(memory, 1),
    allow,
    kill,
  ];
  const mmap = checkLength(24);
  return Buffer.concat([
    load(4),
    equal(abi.arch, 1, 0),
    kill,
    load(0),
    instruction(0x35, 0, 1, 0x40000000),
    kill, // Reject x32 syscall numbers.
    equal(abi.mmap, 2, 0),
    equal(abi.mremap, 1 + mmap.length, 0),
    allow,
    ...mmap,
    ...checkLength(32),
  ]);
}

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
  const filter = memoryFilter();
  let dir: string | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "groveindex-parser-"));
    const mounts = ["--ro-bind", await memoryGuard(dir), "/memory.so"];
    if (options.input !== undefined) {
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
      "--seccomp",
      "3",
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
      loader,
      "--preload",
      "/memory.so",
      "/parser",
      ...args,
    ];
    return await execute(argv, options, filter);
  } catch (cause) {
    if (cause instanceof GroveIndexError) throw cause;
    throw failure("could not start", cause);
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

function execute(argv: string[], options: Options, filter: Buffer) {
  return new Promise<{ code: number; stdout: Uint8Array; stderr: string }>((accept, reject) => {
    const child = spawn("/usr/bin/prlimit", argv, {
      env: {},
      stdio: ["pipe", "pipe", "pipe", "pipe"],
    });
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
      return chunks;
    }
    const output = collect(child.stdout, 512 * MiB);
    const diagnostics = collect(child.stderr, 16 * MiB);
    child.on("error", (cause) => {
      stopped ??= failure("could not start", cause);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (stopped) return reject(stopped);
      const raw = Buffer.concat(diagnostics).toString("utf8");
      if (!raw.startsWith(guardReady)) return reject(failure("could not start", raw));
      const stderr = raw.slice(guardReady.length);
      if (code === null || code >= 128) {
        const stdoutBytes = output.reduce((size, chunk) => size + chunk.length, 0);
        return reject(failure(`terminated (${signal ?? code})`, { stderr, stdoutBytes }));
      }
      if (code && /^(prlimit|unshare|bwrap|\/env):/.test(stderr)) {
        return reject(failure("could not start", stderr));
      }
      accept({ code, stdout: Buffer.concat(output), stderr });
    });
    const rules = child.stdio[3];
    if (rules instanceof Writable) {
      rules.on("error", () => stop("filter pipe failed"));
      rules.end(filter);
    } else stop("missing filter pipe");
    child.stdin.on("error", () => {});
    child.stdin.end(options.stdin);
  });
}
