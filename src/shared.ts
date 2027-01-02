import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { convertWithOption, globalOptions } from "./cli.ts";
import { type GroveIndexClient, type GroveIndexClientOptions, socketTransport } from "./client.ts";
import { privateFolder } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import { rerankerKeyEnv } from "./hosted/reranker.ts";
import { checkVideoOptions } from "./media.ts";
import { ASK_MS, hold } from "./ledger-lock.ts";
import { defaultModelsDir, defaultStateDir } from "./paths.ts";
import { readSettings } from "./serve-settings.ts";
import { checkCacheLimit } from "./lance-store/session.ts";
import { checkFields, type Fields } from "./store.ts";
import { packageVersion } from "./version.ts";

export interface SharedOptions {
  backend: "shared";
  folder: string;
  index?: string;
  collection?: string;
  fields?: Fields;
  /** Bytes for LanceDB caches across all collections in the process. */
  cacheLimit?: number;
  models?: string;
  state?: string;
  embedder?: string;
  embedderKeyEnv?: string;
  embedderProfile?: string;
  embedderDimension?: number | string;
  embedderRegion?: string;
  textUrl?: string;
  textModel?: string;
  textKeyEnv?: string;
  textDimension?: number | string;
  allowPublicText?: boolean;
  space?: string;
  spaceKeyEnv?: string;
  spaceDimension?: number | string;
  spaceRegion?: string;
  reranker?: string;
  rerankerKeyEnv?: string;
  device?: "auto" | "cpu";
  ffmpeg?: string;
  sceneThreshold?: number;
  frameEvery?: number;
  language?: string;
  speech?: string;
  allowRetention?: boolean;
  embedWords?: boolean;
  removeSecrets?: boolean;
  convertWith?: string[];
}

export interface Start {
  base: string;
  source?: { folder: string; index?: string };
  settings: SharedOptions & { index: string; collection: string };
}
export interface RecordFile {
  pid: number;
  socket: string;
  key: string;
}
type Reply =
  | { ready: true }
  | { busy: true }
  | { error: { code: string; message: string; hint?: string; details: Record<string, unknown> } };

function unavailable(cause: unknown) {
  return new GroveIndexError("unavailable", "Could not start the shared index.", {
    cause,
    details: { reason: String(cause) },
  });
}

function resolveOptions(o: SharedOptions, env: NodeJS.ProcessEnv, session: boolean) {
  const { program: root } = globalOptions({ stdout: () => {}, stderr: () => {} });
  const serve = root.command("shared").addOption(convertWithOption());
  checkCacheLimit(o.cacheLimit);
  if (
    o.fields !== undefined &&
    (!o.fields || typeof o.fields !== "object" || Array.isArray(o.fields))
  )
    throw new GroveIndexError("invalid_input", "Expected shared fields to be an object.");
  const fields = checkFields({ ...o.fields });
  for (const [name, value] of Object.entries(o)) {
    if (name === "fields" || name === "cacheLimit") continue;
    if (name === "backend" || value === undefined) continue;
    const option = root.options.find((option) => option.attributeName() === name);
    const invalid = () =>
      new GroveIndexError("invalid_input", `Invalid shared index option "${name}".`, {
        hint: 'For an embedder object use backend: "local".',
      });
    if (name === "convertWith") {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw invalid();
      serve.setOptionValueWithSource(name, value, "cli");
      continue;
    }
    if (!option || ["server", "serverKeyEnv", "json", "version", "help"].includes(name))
      throw invalid();
    const dimension = name.endsWith("Dimension");
    if (
      typeof value !==
        (option.isBoolean() || option.negate
          ? "boolean"
          : name === "sceneThreshold" || name === "frameEvery"
            ? "number"
            : "string") &&
      !(dimension && typeof value === "number")
    )
      throw invalid();
    if (typeof value === "number" && !Number.isFinite(value)) throw invalid();
    root.setOptionValueWithSource(name, dimension ? String(value) : value, "cli");
  }
  if (!o.folder) throw new GroveIndexError("invalid_input", "A shared index needs a folder.");
  // MCP already resolved the CLI defaults. Do not apply serve-only environment settings.
  if (!session) readSettings(serve, env);
  const { serverKeyEnv: _, ...settings } = serve.optsWithGlobals<
    SharedOptions & { serverKeyEnv: string }
  >();
  if (session && o.reranker === undefined) delete settings.reranker;
  const video = checkVideoOptions({
    sceneThreshold: settings.sceneThreshold,
    frameEveryS: settings.frameEvery,
  });
  settings.sceneThreshold = video.sceneThreshold;
  settings.frameEvery = video.frameEveryS;
  if (settings.reranker) settings.rerankerKeyEnv ??= rerankerKeyEnv(settings.reranker);
  if (settings.device && !["auto", "cpu"].includes(settings.device))
    throw new GroveIndexError("invalid_input", "Choose auto or cpu for device.");
  const state = resolve(settings.state ?? defaultStateDir(env));
  settings.models = resolve(settings.models ?? defaultModelsDir(env));
  settings.embedWords ??= true;
  const index = resolve(settings.index ?? join(o.folder, ".gidx"));
  return {
    ...settings,
    state,
    index,
    fields,
    cacheLimit: o.cacheLimit,
    collection: settings.collection ?? "default",
  };
}

async function address(o: SharedOptions, version: string, session: boolean) {
  const env = { ...process.env };
  const settings = resolveOptions(o, env, session);
  // Only the digest includes key values. The record has a separate, per-run write key.
  const keys: NodeJS.ProcessEnv = Object.create(null);
  for (const [name, value] of Object.entries(settings))
    if (name.endsWith("KeyEnv") && typeof value === "string") keys[value] = env[value];
  if (
    [settings.embedder, settings.space, settings.reranker].some((name) =>
      name?.startsWith("cloudflare/"),
    )
  ) {
    keys.CLOUDFLARE_ACCOUNT_ID = env.CLOUDFLARE_ACCOUNT_ID;
    keys.CLOUDFLARE_GATEWAY_ID = env.CLOUDFLARE_GATEWAY_ID;
  }
  // Keep the starter's environment, replacing GroveIndex defaults used by lower layers
  // with their values at open, including on a later restart.
  for (const name of Object.keys(env)) if (name.startsWith("GROVEINDEX_")) delete env[name];
  Object.assign(env, keys, {
    GROVEINDEX_MODELS: settings.models,
    GROVEINDEX_STATE: settings.state,
    GROVEINDEX_DEVICE: settings.device,
    GROVEINDEX_FFMPEG: settings.ffmpeg,
    GROVEINDEX_EXACT_VECTORS: process.env.GROVEINDEX_EXACT_VECTORS,
    GROVEINDEX_VARIANT: process.env.GROVEINDEX_VARIANT,
  });
  try {
    const dir = join(settings.state, "shared");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()))
      throw Error("Invalid shared state directory");
    if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
    await privateFolder(settings.index);
    settings.index = await realpath(settings.index);
    const source = session
      ? { folder: resolve(o.folder), ...(o.index !== undefined && { index: settings.index }) }
      : undefined;
    settings.folder = settings.index;
    const { collection: _collection, fields: _fields, ...processSettings } = settings;
    const hash = createHash("sha256")
      .update(
        JSON.stringify([
          version,
          ...(source ? [source] : []),
          Object.entries(processSettings).sort(),
          Object.entries(keys).sort(),
          env.GROVEINDEX_EXACT_VECTORS,
          env.GROVEINDEX_VARIANT,
        ]),
      )
      .digest("hex");
    return { start: { base: join(dir, hash), settings, ...(source && { source }) }, env };
  } catch (error) {
    throw unavailable(error);
  }
}

const REACH_MS = 10_000;

async function connect(base: string, signal = AbortSignal.timeout(REACH_MS)) {
  let record: RecordFile;
  try {
    record = JSON.parse(await readFile(base + ".json", "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return;
    throw error;
  }
  if (
    !record?.socket ||
    typeof record.socket !== "string" ||
    !record.key ||
    typeof record.key !== "string"
  )
    return;
  let gone = false;
  const transport = socketTransport(record.socket, () => {
    gone = true;
  });
  try {
    const response = await transport.fetch("http://localhost/healthz", {
      method: "GET",
      signal,
      headers: {},
    });
    await response.text();
    if (response.ok && !gone)
      return {
        record,
        transport,
        invalidate() {
          gone = true;
        },
        get gone() {
          return gone;
        },
      };
  } catch {
    /* A killed owner leaves its record behind. */
  }
  await transport.close();
}

async function launch(start: Start, env: NodeJS.ProcessEnv) {
  const fd = openSync(start.base + ".log", "a", 0o600);
  let child: ReturnType<typeof fork>;
  try {
    child = fork(new URL("./shared-process" + extname(import.meta.filename), import.meta.url), [], {
      detached: true,
      execArgv: [],
      env,
      stdio: ["ignore", fd, fd, "ipc"],
      windowsHide: true,
    });
  } finally {
    closeSync(fd);
  }
  try {
    const reply = await new Promise<Reply>((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        reject(Error(`Shared process exited (${signal ?? code}). See ${start.base}.log`)),
      );
      child.send(start);
    });
    if ("busy" in reply) return;
    if ("error" in reply) {
      const { code, message, ...options } = reply.error;
      throw new GroveIndexError(code, message, options);
    }
    const opened = await connect(start.base);
    if (!opened) throw Error("The shared process did not answer on its socket.");
    return opened;
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

async function acquire(start: Start, env: NodeJS.ProcessEnv) {
  try {
    let until = performance.now() + REACH_MS;
    let deadline = AbortSignal.timeout(REACH_MS);
    for (;;) {
      const before = performance.now();
      const opened = await connect(start.base, deadline);
      if (opened) return opened;
      // The starter holds the election until its connection is established. The
      // child owns the other lock, which survives the loss of the starter.
      const election = hold(start.base + ".start.lock");
      if (!election) {
        // A cold start can spend longer than REACH_MS warming models before listen.
        // Probe the new record with a fresh deadline once the starter lets go.
        for (;;) {
          await sleep(ASK_MS);
          const ready = hold(start.base + ".start.lock");
          if (!ready) continue;
          ready.release();
          break;
        }
        const left = Math.max(1, Math.ceil(until - before));
        until = performance.now() + left;
        deadline = AbortSignal.timeout(left);
        continue;
      }
      try {
        const running = hold(start.base + ".lock");
        if (running) {
          running.release();
          const started = await launch(start, env);
          if (started) return started;
        }
      } finally {
        election.release();
      }
      if (deadline.aborted) throw Error("The shared process did not answer on its socket.");
      await sleep(ASK_MS);
    }
  } catch (error) {
    if (error instanceof GroveIndexError) throw error;
    throw unavailable(error);
  }
}

export async function sharedClient(
  o: SharedOptions,
  Client: new (options: GroveIndexClientOptions) => GroveIndexClient,
  version = packageVersion,
  session = false,
): Promise<GroveIndexClient & { close(): Promise<void> }> {
  const { start, env } = await address(o, version, session);
  const open = async () => {
    const connection = await acquire(start, env);
    const { collection, fields } = start.settings;
    try {
      const response = await connection.transport.fetch("http://localhost/shared/open", {
        method: "POST",
        headers: {
          authorization: "Bearer " + connection.record.key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ collection, fields }),
      });
      const text = await response.text();
      if (!response.ok) {
        const { error } = JSON.parse(text);
        throw new GroveIndexError(error.code, error.message, error);
      }
      return connection;
    } catch (error) {
      await connection.transport.close();
      if (error instanceof GroveIndexError) throw error;
      throw unavailable(error);
    }
  };
  let current = await open();
  let opening: ReturnType<typeof acquire> | undefined;
  let closed = false;
  class SharedClient extends Client {
    protected override readonly transportFailure = "unavailable" as const;
  }
  const client = new SharedClient({
    url: "http://localhost",
    key: current.record.key,
    collection: start.settings.collection,
    fetch: async (input, init) => {
      if (closed) throw Error("Index closed");
      if (current.gone) {
        opening ??= current.transport
          .close()
          .then(open)
          .then((next) => (current = next))
          .finally(() => {
            opening = undefined;
          });
        await opening;
      }
      const options = init as Parameters<typeof current.transport.fetch>[1];
      options.headers.authorization = "Bearer " + current.record.key;
      const connection = current;
      try {
        return (await connection.transport.fetch(String(input), options)) as unknown as Response;
      } catch (error) {
        connection.invalidate();
        throw error;
      }
    },
  });
  return Object.assign(client, {
    close: async () => {
      closed = true;
      await opening;
      await current.transport.close();
    },
  });
}
