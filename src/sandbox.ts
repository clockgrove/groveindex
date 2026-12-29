import { existsSync, fstatSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { constants, tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { basename, extname, join, posix, resolve, sep } from "node:path";
import { GroveIndexError } from "./errors.ts";
import { processMemory } from "./memory.ts";
import { slots } from "./several.ts";

const requests = new AsyncLocalStorage<{ timeoutMs?: number }>();

export function inServer(): boolean {
  return requests.getStore() !== undefined;
}

export function serverScope<T>(fn: () => T, limits: { timeoutMs?: number } = {}): T {
  return requests.run(limits, fn);
}

/** How long the parser sandbox may take over one document in this server scope; undefined leaves runSandbox's own 600 s. */
export const documentTimeout = (): number | undefined => requests.getStore()?.timeoutMs;

// Recreate the installed dependency graph under private names. In particular,
// pnpm links often point outside a package and hoisted installs share a root
// with unrelated applications. Neither the project nor its ancestors are mounted.
export function nodeRuntime(sources: string[], dependencies: string[]) {
  const ext = extname(import.meta.filename);
  const files: [string, string][] = [
    [join(import.meta.dirname, "../package.json"), "/app/package.json"],
  ];
  const links: [string, string][] = [];
  for (const name of sources) {
    files.push([join(import.meta.dirname, name + ext), "/app/src/" + name + ext]);
  }
  const packages = new Map<string, string>();
  const nested = new Set<string>();
  // `top` is the mounted package that holds `from`, and `parent` its private directory.
  function mount(from: string, parent: string, name: string, top?: string) {
    const paths = createRequire(join(from, "package.json")).resolve.paths(name) ?? [];
    const location = paths
      .filter((p) => basename(p) === "node_modules")
      .map((p) => join(p, name))
      .find((p) => existsSync(join(p, "package.json")));
    if (!location) return;
    const root = realpathSync(location);
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const needs = Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies });
    // npm nests a package inside another to keep two versions apart. The mount of the outer one
    // already holds it, so Node looks up what it needs from there.
    if (top && root.startsWith(top + sep)) {
      if (nested.has(root)) return;
      nested.add(root);
      for (const dep of needs) mount(root, parent, dep, top);
      return;
    }
    const dest = posix.join(parent, "node_modules", name);
    const known = packages.get(root);
    const dir = known ?? "/deps/" + packages.size;
    if (!links.some(([, at]) => at === dest)) links.push([dir + "/pkg", dest]);
    if (known) return;
    packages.set(root, dir);
    files.push([root, dir + "/pkg"]);
    for (const dep of needs) mount(root, dir, dep, root);
  }
  for (const name of dependencies) mount(import.meta.dirname, "/app", name);
  return { files, links };
}

/** The arguments that start one of these sources in `nodeRuntime`, and its environment. */
export function nodeWorker(source: string): string[] {
  return [
    // Limit Wasm reservations to 4096 pages (256 MiB) so Node can load
    // TypeScript and start the GroveConvert worker within RLIMIT_AS.
    "--disable-wasm-trap-handler",
    "--wasm-max-mem-pages=4096",
    "--v8-pool-size=1",
    `/app/src/${source}${extname(import.meta.filename)}`,
  ];
}
// RLIMIT_AS counts what a process reserves, not what it uses. LiteParse starts a thread for each
// processor, and glibc reserves 64 MiB for each thread. PDFium's allocator reserves 1 GiB at once.
nodeWorker.env = { MALLOC_ARENA_MAX: "2", MIMALLOC_ARENA_RESERVE: "64MiB" };

interface Options {
  browser?: boolean;
  stdin?: Uint8Array;
  timeoutMs?: number;
  /** Bytes, or the path of a regular file, bound read-only at `/input.mp4`. */
  input?: Uint8Array | { path: string };
  outputDir?: string;
  /** Most bytes the parser may write to `outputDir`. */
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** The parser's whole environment. Default none. */
  env?: Record<string, string>;
  runtime?: { files: [string, string][]; links: [string, string][] };
  /** Starts at once, without waiting for its turn. */
  now?: boolean;
}

const MiB = 1024 * 1024;
const memory = 2048 * MiB;

// RLIMIT_AS bounds total address space but returns a catchable ENOMEM. Kill
// the process at syscall entry for a mapping larger than the entire budget.
function memoryFilter(browser = false) {
  const abi =
    process.arch === "x64"
      ? { arch: 0xc000003e, mmap: 9, mremap: 25, memfd: 319 }
      : process.arch === "arm64"
        ? { arch: 0xc00000b7, mmap: 222, mremap: 216, memfd: 279 }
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
  // V8 and PartitionAlloc reserve large inaccessible address ranges before use.
  const mmap = [...(browser ? [load(32), equal(0, 0, 1), allow] : []), ...checkLength(24)];
  return Buffer.concat([
    load(4),
    equal(abi.arch, 1, 0),
    kill,
    load(0),
    instruction(0x35, 0, 1, 0x40000000),
    kill, // Reject x32 syscall numbers.
    // Chromium then shares memory through files in /tmp, whose size is limited.
    ...(browser
      ? [equal(abi.memfd, 0, 1), instruction(0x06, 0, 0, 0x00050000 | constants.errno.ENOSYS)]
      : []),
    equal(abi.mmap, 2, 0),
    equal(abi.mremap, 1 + mmap.length, 0),
    allow,
    ...mmap,
    ...checkLength(32),
  ]);
}

function failure(reason: string, cause?: unknown, started = true) {
  return new GroveIndexError("decode_failed", `Parser sandbox: ${reason}`, {
    details: { reason, ...(!started && { started }) },
    cause,
  });
}

/** Whether the decoder or its sandbox never ran, which says nothing about the file. */
export const neverStarted = (error: unknown): boolean =>
  error instanceof GroveIndexError &&
  error.code === "decode_failed" &&
  error.details.started === false;

/**
 * How many files, recordings and web pages are read at once. The limits let each use up to about
 * 1.8 GiB, and a server with every local model takes up to 4.2 GiB beside them, so in 6 GiB there is
 * room for one.
 */
export const turn = slots(Math.max(1, Math.floor(processMemory() / (4 * 1024 * MiB))));

/**
 * The parent supplies a trusted binary, input bytes and optionally an empty private frame directory.
 * The time limit starts when the work does, not while it waits for its turn.
 */
export function runSandbox(command: string, args: string[], options: Options = {}) {
  const run = () =>
    launch(command, args, options, (argv, filter, input) => execute(argv, options, filter, input));
  return options.now ? run() : turn(run);
}

/** Where Linux lists a process's open files, each a way to open the same file again. */
export const OPEN_FILES = "/proc/self/fd/";
/** The numbers its input and the pipe that tells its process id have in a sandbox's launcher. */
const INPUT_FD = 4;
const INFO_FD = 5;

/** Opens a regular file for reading. It follows no link at the end of its path, unless that is an open file's. */
export async function openRegular(path: string) {
  const { O_RDONLY, O_NONBLOCK = 0, O_NOFOLLOW = 0 } = fsConstants;
  const follow = path.startsWith(OPEN_FILES);
  const file = await open(path, O_RDONLY | O_NONBLOCK | (follow ? 0 : O_NOFOLLOW));
  if (fstatSync(file.fd).isFile()) return file;
  await file.close();
  throw new Error("It is not a regular file.");
}

/** Lays out the sandbox's folder for `run`, and removes it when that is done. */
async function launch<T>(
  command: string,
  args: string[],
  options: Options,
  run: (argv: string[], filter: number, input?: number) => Promise<T>,
): Promise<T> {
  if (process.platform !== "linux" || !process.getuid?.()) {
    throw failure("requires a non-root Linux user", undefined, false);
  }
  options.signal?.throwIfAborted();
  const filter = memoryFilter(options.browser);
  let dir: string | undefined;
  let input: Awaited<ReturnType<typeof open>> | undefined;
  try {
    dir = await mkdtemp(join(tmpdir(), "groveindex-parser-"));
    const mounts: string[] = [];
    if (options.runtime) {
      // Node's os.homedir() needs a passwd entry when HOME is absent. GroveConvert
      // puts its bundled OCR data in this job's private cache.
      const passwd = join(dir, "passwd");
      await writeFile(
        passwd,
        `parser:x:${process.getuid()}:${process.getgid?.()}::/tmp:/bin/false\n`,
      );
      mounts.push("--ro-bind", passwd, "/etc/passwd");
      for (const [file, dest] of options.runtime.files) mounts.push("--ro-bind", file, dest);
      for (const [target, dest] of options.runtime.links) mounts.push("--symlink", target, dest);
    }
    if (options.browser) {
      mounts.push(
        "--proc",
        "/proc",
        "--ro-bind",
        "/usr/share/fonts",
        "/usr/share/fonts",
        "--ro-bind",
        "/etc/fonts",
        "/etc/fonts",
      );
    }
    if (options.input !== undefined) {
      let path = join(dir, "input");
      if (options.input instanceof Uint8Array)
        await writeFile(path, options.input, { mode: 0o600 });
      else path = options.input.path;
      input = await openRegular(path).catch((cause) => {
        throw failure("the input is not a file it can open", cause);
      });
      // The open file itself is bound.
      mounts.push("--ro-bind", OPEN_FILES + INPUT_FD, "/input.mp4");
    }
    if (options.outputDir)
      mounts.push("--bind", options.outputDir, "/frames", "--info-fd", String(INFO_FD));
    // unshare leaves even loopback down. The nested user namespace prevents
    // the parser from acquiring capabilities in the network namespace.
    // GroveConvert starts a second V8 isolate with its own reserved code range.
    // Keep the 2 GiB single-mapping filter for both runtimes.
    // Chromium reserves TiB of inaccessible virtual memory. Bound writable private data separately
    // with RLIMIT_DATA for this job, low enough that its other processes fit beside the largest.
    const addressSpace = options.browser
      ? 2 * 1024 * 1024 * MiB
      : options.runtime
        ? 4096 * MiB
        : memory;
    const argv = [
      `--as=${addressSpace}:${addressSpace}`,
      ...(options.browser ? [`--data=${1536 * MiB}:${1536 * MiB}`] : []),
      "--core=0:0",
      ...(options.maxOutputBytes === undefined
        ? []
        : [`--fsize=${options.maxOutputBytes + 1}:${options.maxOutputBytes + 1}`]),
      "--",
      // When the server's container is out of memory, the kernel ends a parser, not the server.
      "/usr/bin/choom",
      "--adjust",
      "1000",
      "--",
      "/usr/bin/unshare",
      "--user",
      "--map-current-user",
      "--net",
      // Threads count too. Here, inside a user namespace of its own, only this sandbox's do.
      "/usr/bin/prlimit",
      "--nproc=1024:1024",
      "--",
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
      String((options.browser ? 512 : 64) * MiB),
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
      ...Object.entries(options.env ?? {}).map(([name, value]) => `${name}=${value}`),
      "/parser",
      ...args,
    ];
    // Supply the complete filter before launch so an early exit cannot mask
    // the launcher's diagnostic with a broken pipe.
    const path = join(dir, "seccomp");
    await writeFile(path, filter, { mode: 0o600 });
    const rules = await open(path, "r");
    try {
      return await run(argv, rules.fd, input?.fd);
    } finally {
      await rules.close();
    }
  } catch (cause) {
    if (cause instanceof GroveIndexError) throw cause;
    options.signal?.throwIfAborted();
    throw failure("could not start", cause, false);
  } finally {
    await input?.close();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}

/** How a sandbox ended that was ended by a signal. Bubblewrap reports signal n as 128 + n. */
function ended(code: number | null, signal: NodeJS.Signals | null): string {
  const how = `terminated (${signal ?? code})`;
  if (code === 128 + constants.signals.SIGKILL) return `${how}: the server is out of memory`;
  // A library that gets no memory aborts, and most do so without a word.
  if (code === 128 + constants.signals.SIGABRT) return `${how}: it may need too much memory`;
  return how;
}

const notStarted = (code: number | null, stderr: string) =>
  !!code && /^(prlimit|choom|unshare|bwrap|\/env):/.test(stderr);

/** The most of its diagnostics a sandbox that stays open keeps. */
const KEPT_DIAGNOSTICS = 64 * 1024;

/**
 * A sandbox that stays open and answers one question after the other, so that only the first waits
 * for a process to start. A question is a line with an id of its own and base64 of its JSON, and the
 * answer a line with the same id and JSON. Anything else it writes closes it: an answer must never
 * reach another question. Once closed it refuses every question. It does not keep the server's
 * process alive.
 */
export class OpenSandbox {
  /** The questions it has answered. */
  answered = 0;
  closed = false;
  private child: ReturnType<typeof spawn> | undefined;
  private waiting: (PromiseWithResolvers<unknown> & { id: string }) | undefined;
  private readonly start: (line: string, answer: Promise<unknown>) => void;

  constructor(command: string, args: string[], options: Options) {
    this.start = (line, answer) => {
      launch(command, args, options, async (argv, filter) => {
        this.spawn(argv, filter).stdin!.write(line);
        // Everything it opens at its start is open once it answers.
        await answer.catch(() => {});
      }).catch((error) => this.fail(error));
    };
  }

  private spawn(argv: string[], filter: number) {
    const child = spawn("/usr/bin/prlimit", argv, {
      env: {},
      stdio: ["pipe", "pipe", "pipe", filter],
    });
    this.child = child;
    let line: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let broken: unknown;
    child.stdout!.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      const { waiting } = this;
      if (!waiting) return this.fail(failure("wrote without a question"));
      const end = chunk.indexOf(10);
      size += chunk.length;
      if (size > 512 * MiB) return this.fail(failure("output limit exceeded"));
      line.push(end < 0 ? chunk : chunk.subarray(0, end));
      if (end < 0) return;
      const reply = Buffer.concat(line).toString("utf8");
      line = [];
      size = 0;
      const id = `${waiting.id} `;
      if (end !== chunk.length - 1 || !reply.startsWith(id))
        return this.fail(failure("wrote something other than its answer"));
      let value: unknown;
      try {
        value = JSON.parse(reply.slice(id.length));
      } catch (cause) {
        return this.fail(failure("answered with no JSON", cause));
      }
      this.answered++;
      this.waiting = undefined;
      waiting.resolve(value);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-KEPT_DIAGNOSTICS);
    });
    child.stdin!.on("error", () => {});
    child.on("error", (cause) => {
      broken = cause;
    });
    child.on("close", (code, signal) =>
      this.fail(
        broken || notStarted(code, stderr)
          ? failure("could not start", broken ?? stderr, false)
          : failure(ended(code, signal), { stderr }),
      ),
    );
    child.unref();
    for (const stream of [child.stdin, child.stdout, child.stderr])
      (stream as unknown as { unref(): void }).unref();
    if (this.closed) child.kill("SIGKILL");
    return child;
  }

  private fail(error: unknown) {
    this.closed = true;
    this.child?.kill("SIGKILL");
    const { waiting } = this;
    this.waiting = undefined;
    waiting?.reject(error);
  }

  /** One question at a time. */
  async ask(question: unknown, timeoutMs = 600_000): Promise<unknown> {
    if (this.closed || this.waiting) throw failure("is not free");
    const answer = { ...Promise.withResolvers<unknown>(), id: randomUUID() };
    // In base64 nothing in the question ends the line.
    const line = `${answer.id} ${Buffer.from(JSON.stringify(question)).toString("base64")}\n`;
    this.waiting = answer;
    // The timer also keeps the server's process alive until the answer is here.
    const timer = setTimeout(() => this.fail(failure("timed out")), timeoutMs);
    try {
      if (this.child) this.child.stdin!.write(line);
      else this.start(line, answer.promise);
      return await answer.promise;
    } finally {
      clearTimeout(timer);
    }
  }

  close() {
    this.fail(failure("was closed"));
  }
}

/** The bytes of the files in `dir`, and whether they are all regular files. */
async function written(dir: string): Promise<{ bytes: number; regular: boolean }> {
  let bytes = 0;
  let regular = true;
  for (const entry of await readdir(dir)) {
    const stat = await lstat(join(dir, entry)).catch(() => undefined);
    if (stat?.isFile()) bytes += stat.size;
    else if (stat) regular = false;
  }
  return { bytes, regular };
}

/** Lets the caller read and delete what a parser that has ended left in `dir`. */
async function openUp(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await openUp(path);
    else if (entry.isFile()) await chmod(path, 0o600);
  }
}

/**
 * Waits until every process of a sandbox has ended. `info` is what bubblewrap says of it: the id of
 * the sandbox's first process, which ends only after all the others have.
 */
async function allEnded(info: string): Promise<void> {
  const pid = /"child-pid":\s*(\d+)/.exec(info)?.[1];
  if (!pid) return;
  const until = performance.now() + 10_000;
  for (;;) {
    const stat = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
    const state = stat.slice(stat.lastIndexOf(")") + 2)[0];
    if (!state || "ZX".includes(state)) return;
    if (performance.now() > until) throw failure("did not end");
    await sleep(2);
  }
}

function execute(argv: string[], options: Options, filterFd: number, inputFd?: number) {
  return new Promise<{ code: number; stdout: Uint8Array; stderr: string }>((accept, reject) => {
    const child = spawn("/usr/bin/prlimit", argv, {
      env: {},
      stdio: [
        "pipe",
        "pipe",
        "pipe",
        filterFd,
        inputFd ?? "ignore",
        ...(options.outputDir ? ["pipe" as const] : []),
      ],
    });
    let info = "";
    (child.stdio as (NodeJS.ReadableStream | undefined)[])[INFO_FD]
      ?.on("data", (chunk: Buffer) => {
        info += chunk.toString("utf8");
      })
      .on("error", () => {});
    let stopped: GroveIndexError | undefined;
    const stop = (reason: string) => {
      if (stopped) return;
      stopped = failure(reason);
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop("timed out"), options.timeoutMs ?? 600_000);
    const aborted = () => child.kill("SIGKILL");
    options.signal?.addEventListener("abort", aborted, { once: true });
    if (options.signal?.aborted) aborted();
    // RLIMIT_FSIZE stops one file a byte past the limit, so a parser that handles the signal is
    // still seen to have passed it. The folder's total is watched while the parser runs, and
    // checked once more when it ends.
    const { outputDir, maxOutputBytes } = options;
    const wrong = async (): Promise<string | undefined> => {
      if (outputDir === undefined) return undefined;
      const { bytes, regular } = await written(outputDir);
      if (!regular) return "it wrote something other than regular files";
      return bytes > (maxOutputBytes ?? Infinity) ? "output limit exceeded" : undefined;
    };
    let watching = false;
    const watch = setInterval(async () => {
      if (watching) return;
      watching = true;
      const reason = await wrong().catch(() => "its output cannot be read");
      if (reason) stop(reason);
      watching = false;
    }, 200);
    const settle = () => {
      clearTimeout(timer);
      clearInterval(watch);
      options.signal?.removeEventListener("abort", aborted);
    };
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
    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr) {
      stop("missing parser pipe");
      settle();
      child.on("error", reject);
      return reject(stopped);
    }
    const output = collect(stdout, 512 * MiB);
    const diagnostics = collect(stderr, 16 * MiB);
    child.on("error", (cause) => {
      stopped ??= failure("could not start", cause, false);
    });
    child.on("close", async (code, signal) => {
      settle();
      try {
        // The output is complete once every process has ended.
        if (outputDir && code === 0 && !info) throw failure("its process is not known");
        await allEnded(info);
        if (outputDir) await openUp(outputDir);
      } catch (error) {
        return reject(error);
      }
      if (options.signal?.aborted) return reject(options.signal.reason);
      if (!stopped) {
        const reason =
          code === 128 + constants.signals.SIGXFSZ
            ? "output limit exceeded"
            : await wrong().catch(() => "its output cannot be read");
        if (reason) stop(reason);
      }
      if (stopped) return reject(stopped);
      const stderr = Buffer.concat(diagnostics).toString("utf8");
      // FFmpeg indents metadata (including arbitrary titles). Parser diagnostics
      // start at the left margin, even when the parser recovers and exits zero.
      // FFmpeg says it cannot start a thread when there is no memory for one.
      if (
        /^(?=\S).*\b(?:ENOMEM|Cannot allocate memory|Out of memory)\b/im.test(stderr) ||
        (code && /^(?=\S).*\bResource temporarily unavailable\b/im.test(stderr))
      ) {
        return reject(failure("out of memory", stderr));
      }
      // Bubblewrap reports a parser killed by signal n as 128 + n. FFmpeg's own errors reach higher codes.
      if (code === null || (code > 128 && code < 160)) {
        const stdoutBytes = output.reduce((size, chunk) => size + chunk.length, 0);
        return reject(failure(ended(code, signal), { stderr, stdoutBytes }));
      }
      if (notStarted(code, stderr)) {
        return reject(failure("could not start", stderr, false));
      }
      accept({ code, stdout: Buffer.concat(output), stderr });
    });
    stdin.on("error", () => {});
    stdin.end(options.stdin);
  });
}
