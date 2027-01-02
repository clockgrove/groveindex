#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { access, constants, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { mistralOcrConverter } from "@clockgrove/groveconvert";
import { Command, CommanderError, Option } from "commander";
import { checkFolder } from "./folder.ts";
import type { UnreadDocument } from "./source.ts";
import { GTE_RERANKER_MANIFEST } from "./model-manifest.ts";
import { checkNativeInstall, nativeStatus } from "./native-install.ts";
import { lastMcpReranker } from "./auto-reranker.ts";
import { setupModel } from "./setup.ts";
import { defaultModelsDir } from "./paths.ts";
import {
  askedForAccelerator,
  currentDevice,
  selectedProvider,
  type Device,
  withDevice,
} from "./device.ts";
import type { BaselinePiece } from "./contract/baseline.ts";
import type { CaptureForecast } from "./contract/conversion.ts";
import type { PutDocument } from "./contract/documents.ts";
import type { Example, FindQuery } from "./contract/find.ts";
import type { Index } from "./contract/index-interface.ts";
import type { Snapshot, SomeDocuments } from "./contract/backup.ts";
import type { BackupSettings } from "./folder-copy.ts";
import type { IngestJobStatus } from "./contract/jobs.ts";
import { receiveMissing, reindexFolder } from "./folder-reindex.ts";
import type { ReindexAction, ReindexPlan, ReindexStatus } from "./contract/reindex.ts";
import { REINDEX_ACTIONS } from "./routes.ts";
import type { IndexStatus, ServerRun } from "./contract/status.ts";
import { waitForJob } from "./portable.ts";
import type { SourceSyncResult } from "./sync-source.ts";
import type { BlobSourceSettings } from "./blob-source.ts";
import { type CollectionInfo, listCollections } from "./collections.ts";
import type { ObjectStoreSettings } from "./open-store.ts";
import { LocalIndex } from "./local.ts";
import { GroveIndexClient } from "./client.ts";
import { MAX_TEXT } from "./search-page.ts";
import { privateFolder } from "./durable.ts";
import { GroveIndexError } from "./errors.ts";
import { checkAllAlone } from "./remove-selector.ts";
import { fromFormat, PUT_FORMATS, type PutFormat } from "./formats.ts";
import type { Embedder, EmbedderInput } from "./embedder.ts";
import { localTextEmbedder } from "./local-endpoint.ts";
import { hostedEmbedder } from "./hosted/embedder.ts";
import { type HostedRerankerName, hostedReranker } from "./hosted/reranker.ts";
import { ROUTE_NAMES, type RouteName } from "./hosted/route.ts";
import { mcpSession } from "./mcp-session.ts";
import type { SharedOptions } from "./shared.ts";
import { mcpHttpHandler, serveMcpStdio } from "./mcp.ts";
import type { PublicHit, PublicLicence } from "./public/provider.ts";
import type { PublicQuery } from "./public/search.ts";
import { createKey, createMetricsKey, createSigningKeyPair } from "./keys.ts";
import { imageInventory } from "./image-inventory.ts";
import { readSettings } from "./serve-settings.ts";
import { keepWarming, type ServerOptions, startServer } from "./server.ts";
import { copyOf, serverStore } from "./tenant.ts";
import { chosenSpeech, defaultSpeechModel, isSpeechModel, speechModelIds } from "./speech.ts";
import { mintToken } from "./token.ts";
import { packageVersion } from "./version.ts";
import { parseWhere } from "./where.ts";
import { DEFAULT_KEY_VARIABLE } from "./wire.ts";
import { namedService } from "./web/service.ts";
import {
  closeIndex,
  exampleFromFile,
  folderOptions,
  folderStatus,
  indexFeeds,
  indexFolder,
  indexWeb,
  validateIgnoreRobots,
  pendingWeb,
  momentOf,
  openSurfaceIndex,
  parsePutBody,
  publicSurface,
  readStdin,
  serverKey,
  type SurfaceOptions,
  mcpSetup,
  setup,
  surfaceCapture,
} from "./surface.ts";

export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** The whole of standard input; reads the process's when absent. */
  stdin?: () => Promise<string>;
}

interface Globals extends SurfaceOptions {
  json?: boolean;
  /** Commander's name for `--frame-every`. */
  frameEvery?: number;
  embedderKeyEnv?: string;
  embedderProfile?: string;
  embedderDimension?: string;
  embedderRegion?: string;
  textUrl?: string;
  textModel?: string;
  textKeyEnv?: string;
  textDimension?: string;
  allowPublicText?: boolean;
  space?: unknown;
  spaceKeyEnv?: string;
  spaceDimension?: string;
  spaceRegion?: string;
  rerankerKeyEnv?: string;
  allowRetention?: boolean;
  retention?: "provider-terms";
}

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

export const convertWithOption = () =>
  new Option(
    "--convert-with <id>",
    "a converter to use for folder documents (repeatable)",
  ).argParser(collect);

const invalid = (message: string, hint?: string): GroveIndexError =>
  new GroveIndexError("invalid_input", message, hint === undefined ? {} : { hint });

const failedLine = ({ id, error }: IngestJobStatus["errors"][number]) =>
  `failed: ${id} (${error.message})`;

const UNREAD_SHOWN = 10;

function unreadLines(unread: UnreadDocument[] = []): string[] {
  const more = unread.length - UNREAD_SHOWN;
  return [
    ...(unread.length ? [`${unread.length} not fully read:`] : []),
    ...unread.slice(0, UNREAD_SHOWN).map(({ id, message }) => {
      const [first = ""] = message.split("\n");
      return `not fully read: ${id} (${first.slice(0, 200)})`;
    }),
    ...(more > 0 ? [`and ${more} more; --json lists them all`] : []),
  ];
}

const queuedLines = (r: SourceSyncResult): string[] => [
  ...unreadLines(r.unread),
  ...("jobs" in r ? r.jobs.map((job) => `job: ${job}`) : []),
  ...(r.errors ?? []).map(failedLine),
];

const REINDEXING: Record<ReindexStatus["state"], string> = {
  none: "not started",
  building: "building",
  paused: "paused",
  missing: "waiting for documents",
  switched: "searches use the new table",
};

function reindexLines(r: ReindexStatus, folder = false): string[] {
  const names = (spaces: { id: string; revision: string }[]) =>
    spaces.map(({ id, revision }) => `${id}@${revision}`).join(", ");
  const ids = r.missing?.ids.slice(0, UNREAD_SHOWN) ?? [];
  return [
    `reindex: ${REINDEXING[r.state] ?? r.state}, ${r.done} of ${r.documents} documents${r.job ? `, job ${r.job}` : ""}`,
    `embedders in use: ${names(r.from)}`,
    r.to
      ? `other embedders: ${names(r.to)}`
      : folder
        ? "other embedders: none (give the embedder options on gidx reindex)"
        : "other embedders: none (set --next-embedder)",
    ...(r.missing
      ? [
          `missing: ${r.missing.documents} documents, which a sync has to send again: ${ids.join(", ")}${r.missing.documents > ids.length ? ", …" : ""}`,
        ]
      : []),
    ...(r.blocked ? [`waiting: ${r.blocked.message}`] : []),
  ];
}

function planLines(r: ReindexPlan): string[] {
  const mib = (bytes: number) => `${Math.ceil(bytes / 2 ** 20)} MiB`;
  const work = (s: ReindexPlan["spaces"][number]) =>
    (["texts", "images", "audio", "video"] as const)
      .filter((kind) => s[kind] > 0)
      .map((kind) => `${s[kind]} ${kind}`)
      .join(", ") || "nothing";
  return [
    ...reindexLines(r),
    ...r.spaces.map((s) => `to embed with ${s.space}: ${work(s)}`),
    `price: ${r.price === "unknown" ? "unknown" : `$${r.price.usd}`}`,
    `disk: needs ${mib(r.disk.neededBytes)}, ${mib(r.disk.freeBytes)} free`,
  ];
}

function jobLines(s: IngestJobStatus): string[] {
  const price = typeof s.price === "object" && s.price.usd > 0 ? `, $${s.price.usd}` : "";
  return [
    `job: ${s.job}`,
    `${s.outcome}: ${s.committed} of ${s.total} indexed, ${s.failed} failed${price}`,
    ...(s.blocked ? [`waiting: ${s.blocked.message}`] : []),
    ...s.errors.map(failedLine),
    ...unreadLines(s.unread),
  ];
}

/** The other documents are indexed and printed; the command still fails. */
function refuseFailed(failed: IngestJobStatus["errors"] = []): void {
  const first = failed[0];
  if (!first) return;
  throw new GroveIndexError(first.error.code, `${failed.length} documents were not indexed.`, {
    hint: "Correct them and index again.",
    details: { ids: failed.map(({ id }) => id) },
  });
}

function parseCount(name: string, text: string): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0)
    throw invalid(`${name} must be a whole number, not "${text}".`);
  return n;
}

function parseNumber(name: string, text: string): number {
  const n = Number(text);
  if (text.trim() === "" || !Number.isFinite(n))
    throw invalid(`${name} must be a number, not "${text}".`);
  return n;
}

function heardLines(h: NonNullable<IndexStatus["heardOtherwise"]>): string[] {
  const own = h.documents - h.pushed;
  return [
    ...(own > 0 ? [`out of date: ${own} heard by another speech model (run gidx index)`] : []),
    ...(h.pushed > 0
      ? [
          `out of date: ${h.pushed} pushed, heard by another speech model (put them again): ${h.pushedIds.slice(0, 10).join(", ")}${h.pushed > 10 ? ", …" : ""}`,
        ]
      : []),
  ];
}

const pieceLine = (p: BaselinePiece): string =>
  p.installed ? `installed, ${p.bytes} bytes, ${p.version}` : "missing";

const CREDENTIAL_FIELDS = ["accessKeyId", "secretAccessKey", "sessionToken"] as const;

function parseCredentials(flag: string, credentials: string[]): Record<string, string> {
  const credentialsEnv: Record<string, string> = {};
  for (const c of credentials) {
    const at = c.indexOf("=");
    const field = at < 0 ? "" : c.slice(0, at);
    const variable = at < 0 ? "" : c.slice(at + 1);
    if (!(CREDENTIAL_FIELDS as readonly string[]).includes(field) || variable === "") {
      throw invalid(
        `${flag} must be <field=VARIABLE>, not "${c}".`,
        `field is one of ${CREDENTIAL_FIELDS.join(", ")}; VARIABLE names an environment variable.`,
      );
    }
    credentialsEnv[field] = variable;
  }
  return credentialsEnv;
}

/** The folder of the index on this machine. */
const indexFolderOf = (g: Pick<Globals, "index" | "folder">): string =>
  g.index ?? join(g.folder, ".gidx");

export interface BlobFlags {
  blobSource?: string;
  blobEndpoint?: string;
  blobRegion?: string;
  blobCredential?: string[];
}

/** The blob source the serve flags describe; credentials are names of environment variables. */
export function blobSourceOptions(o: BlobFlags): BlobSourceSettings | undefined {
  const credentials = o.blobCredential ?? [];
  if (o.blobSource === undefined) {
    if (o.blobEndpoint !== undefined || o.blobRegion !== undefined || credentials.length > 0) {
      throw invalid(
        "--blob-endpoint, --blob-region and --blob-credential need --blob-source.",
        "Add --blob-source <uri>.",
      );
    }
    return undefined;
  }
  const credentialsEnv = parseCredentials("--blob-credential", credentials);
  const options = {
    ...(o.blobEndpoint !== undefined && { endpoint: o.blobEndpoint }),
    ...(o.blobRegion !== undefined && { region: o.blobRegion }),
  };
  return {
    uri: o.blobSource,
    ...(Object.keys(options).length > 0 && { options }),
    ...(credentials.length > 0 && { credentialsEnv }),
  };
}

export interface CopyFlags {
  savedInCopy?: boolean;
  copy?: string;
  copyEndpoint?: string;
  copyRegion?: string;
  copyCredential?: string[];
}

export interface BackupFlags {
  backup?: string;
  backupEndpoint?: string;
  backupRegion?: string;
  backupCredential?: string[];
  backupEvery?: string;
  backupKeep?: string;
}

function hasBackupFlags(o: BackupFlags): boolean {
  return Object.entries(o).some(
    ([flag, value]) =>
      flag.startsWith("backup") &&
      value !== undefined &&
      (!Array.isArray(value) || value.length > 0),
  );
}

const UNITS = { m: 60_000, h: 60 * 60_000, d: 24 * 60 * 60_000 };
function parseDuration(name: string, text: string): number {
  const [, n, unit] = /^(\d+(?:\.\d+)?)([mhd])$/.exec(text) ?? [];
  const ms = Number(n) * UNITS[unit as keyof typeof UNITS];
  if (ms >= UNITS.m && ms <= 36_500 * UNITS.d) return ms;
  throw invalid(`${name} takes a time such as 90m, 24h or 30d, of at least a minute.`);
}

/**
 * Where the snapshots of a copy go. What the backup flags leave out of the endpoint, the region and
 * the credentials is the copy's.
 */
export function backupOptions(
  o: BackupFlags,
  copy?: ObjectStoreSettings,
): BackupSettings | undefined {
  const credentials = o.backupCredential ?? [];
  if (o.backup === undefined) {
    if (hasBackupFlags(o))
      throw invalid("The other --backup flags need --backup.", "Add --backup <s3 url>.");
    return undefined;
  }
  if (!copy)
    throw invalid("--backup needs the copy that snapshots are taken from.", "Add --copy <s3 url>.");
  const options = {
    ...copy.options,
    ...(o.backupEndpoint !== undefined && { endpoint: o.backupEndpoint }),
    ...(o.backupRegion !== undefined && { region: o.backupRegion }),
  };
  return {
    uri: o.backup,
    ...(Object.keys(options).length > 0 && { options }),
    ...(credentials.length > 0 && {
      credentialsEnv: parseCredentials("--backup-credential", credentials),
    }),
    ...(o.backupEvery !== undefined && {
      everyMs: parseDuration("--backup-every", o.backupEvery),
    }),
    ...(o.backupKeep !== undefined && { keepMs: parseDuration("--backup-keep", o.backupKeep) }),
  };
}

/** The bucket place the copy flags describe; credentials are names of environment variables. */
export function copyOptions(o: CopyFlags): ObjectStoreSettings | undefined {
  const credentials = o.copyCredential ?? [];
  if (o.copy === undefined) {
    if (o.copyEndpoint !== undefined || o.copyRegion !== undefined || credentials.length > 0)
      throw invalid(
        "--copy-endpoint, --copy-region and --copy-credential need --copy.",
        "Add --copy <s3 url>.",
      );
    return undefined;
  }
  const options = {
    ...(o.copyEndpoint !== undefined && { endpoint: o.copyEndpoint }),
    ...(o.copyRegion !== undefined && { region: o.copyRegion }),
  };
  return {
    uri: o.copy,
    ...(Object.keys(options).length > 0 && { options }),
    ...(credentials.length > 0 && {
      credentialsEnv: parseCredentials("--copy-credential", credentials),
    }),
  };
}

interface SetupFlags {
  rerank?: boolean;
  cuda: boolean;
  channel?: string;
  connect?: string;
  cdp?: string;
  localModels: boolean;
}

interface ServeFlags extends BlobFlags, CopyFlags, BackupFlags {
  nextEmbedder?: ServerOptions["embedder"];
  nextEmbedderKeyEnv?: string;
  nextEmbedderProfile?: string;
  nextEmbedderDimension?: string;
  nextEmbedderRegion?: string;
  follow?: boolean;
  takeOver?: boolean;
  ownUrl?: string;
  peer?: string[];
  config?: string;
  configJson?: string;
  socket?: string;
  host?: string | true;
  port?: string;
  allowRoot?: string[];
  bodyLimit?: string;
  diskLimit?: string;
  cacheLimit?: string;
  bodyBudget?: string;
  stopTimeout?: string;
  restarts?: string;
  wantedRegion?: string;
}

/** What this server knows of its own run. Cloudflare names its region and location to each Container. */
function ownRun(o: ServeFlags, env: NodeJS.ProcessEnv = process.env): ServerRun | undefined {
  const { CLOUDFLARE_REGION: region, CLOUDFLARE_LOCATION: location } = env;
  const wanted = o.wantedRegion;
  const run: ServerRun = {
    ...imageInventory(env.GROVEINDEX_VARIANT),
    ...(o.restarts !== undefined && { restarts: parseCount("--restarts", o.restarts) }),
    ...(region && { region }),
    ...(location && { location }),
    ...(wanted &&
      region &&
      wanted.toLowerCase() !== region.toLowerCase() && { wantedRegion: wanted }),
  };
  return Object.keys(run).length ? run : undefined;
}

/**
 * The exit code of a server that is to be started again: another one took the index over from it,
 * its next start repairs the index, or the index went back to a snapshot.
 */
const START_AGAIN = 75;

/** The entries of the server's configuration. */
const SERVER_CONFIG = [
  "keys",
  "signingKeys",
  "metricsKeys",
  "tokenLifetimeCeilingS",
  "clockSkewS",
  "fields",
] as const;

/**
 * `gidx serve`: a store over HTTP until SIGINT or SIGTERM.
 * The MCP endpoint is served at /mcp over the same index, behind the same key.
 */
export async function serveCommand(o: Globals & ServeFlags, io: Io): Promise<void> {
  if (o.server !== undefined) {
    throw invalid("serve opens a folder on this machine.", "Drop --server.");
  }
  const blobSource = blobSourceOptions(o);
  const allowedRoots = (o.allowRoot ?? []).map((dir) => {
    try {
      return realpathSync(dir);
    } catch {
      throw invalid(`The allowed root "${dir}" does not exist.`);
    }
  });
  let config: Pick<ServerOptions, (typeof SERVER_CONFIG)[number]>;
  if ((o.config === undefined) === (o.configJson === undefined))
    throw invalid(
      "Pass --config <file> or --config-json <json>.",
      "In the environment, set GROVEINDEX_CONFIG or GROVEINDEX_CONFIG_JSON.",
    );
  try {
    config = JSON.parse(o.configJson ?? (await readFile(o.config!, "utf8")));
    if (!config || !Array.isArray(config.keys)) throw invalid("Missing keys.");
  } catch {
    throw invalid("The server's configuration must be readable JSON with a keys array.");
  }
  const unknown = Object.keys(config).find(
    (name) => !SERVER_CONFIG.some((known) => known === name),
  );
  if (unknown !== undefined)
    throw invalid(
      `The server's configuration has an unknown entry "${unknown}".`,
      `It takes ${SERVER_CONFIG.join(", ")}.`,
    );
  const store = {
    dir: indexFolderOf(o),
    ...(o.diskLimit !== undefined && { diskLimit: parseCount("--disk-limit", o.diskLimit) }),
  };
  const copy = copyOptions(o);
  const backup = backupOptions(o, copy);
  if (o.follow && !copy)
    throw invalid("--follow needs the copy to follow.", "Add --copy <s3 url>.");
  if (o.savedInCopy && !copy)
    throw invalid("--saved-in-copy needs the copy.", "Add --copy <s3 url>.");
  if (o.takeOver && !copy) throw invalid("--take-over needs the copy.", "Add --copy <s3 url>.");
  if (o.ownUrl !== undefined && !o.takeOver)
    throw invalid("--own-url is for a server with --take-over.", "Add --take-over.");
  if (o.peer && !o.takeOver)
    throw invalid("--peer is for a server with --take-over.", "Add --take-over.");
  // A server is ready on an empty folder, so it makes its own. A follower's is made as it follows.
  if (!o.follow)
    try {
      await privateFolder(store.dir);
      await access(store.dir, constants.R_OK | constants.W_OK | constants.X_OK);
    } catch (cause) {
      throw new GroveIndexError(
        "store_settings_invalid",
        `The index folder ${store.dir} cannot be made or written: ${(cause as Error).message}`,
        { hint: "Name a folder this user can write, with --index.", cause },
      );
    }
  // A follower that can no longer follow its copy ends, and its next start restores the copy.
  const ended = Promise.withResolvers<void>();
  // The address is the first line printed, before a resumed job's.
  let early: string[] | undefined = [];
  let warms: (() => void) | undefined;
  // A follower whose saves wait for the copy takes it over when told, and goes on searching. It
  // listens from the start: the signal would end a program that does not. A server that follows
  // nothing listens too, and goes on as it is.
  const started = Promise.withResolvers<{ takeOver(): Promise<void> }>();
  started.promise.catch(() => {});
  const told = () =>
    void started.promise
      .then((server) => server.takeOver())
      .catch((error: Error) => io.stderr(`The copy was not taken over: ${error.message}\n`));
  if ((o.savedInCopy || o.takeOver) && process.platform !== "win32") process.on("SIGUSR2", told);
  const server = await startServer({
    log: (line) => (early ? early.push(line) : io.stdout(`${line}\n`)),
    store: copy
      ? {
          ...store,
          copy: { ...copy, ...(o.savedInCopy && { savedInCopy: true }), ...(backup && { backup }) },
        }
      : store,
    ...(o.follow && { follow: true }),
    ...(o.takeOver !== undefined && {
      takeOver: o.takeOver && {
        ...(o.ownUrl && { url: o.ownUrl }),
        ...(o.peer && { peers: o.peer }),
      },
    }),
    onWriting: () => {
      io.stdout("This server now writes the index's copy.\n");
      // Where the copy is to be repaired, the server reads all of the index again.
      warms?.();
    },
    onFollowEnd: (error) => {
      const { code, message } = error as GroveIndexError;
      const replaced = o.takeOver && code === "conflict";
      io.stderr(
        replaced
          ? "Another server took the index over. This one ends, and its next start stands by.\n"
          : `The copy can no longer be followed: ${message}\n`,
      );
      process.exitCode = replaced ? START_AGAIN : 1;
      ended.resolve();
    },
    onDamaged: () => {
      process.exitCode = START_AGAIN;
      ended.resolve();
    },
    onRestored: () => {
      process.exitCode = START_AGAIN;
      ended.resolve();
    },
    collection: o.collection,
    embedder: o.embedder,
    nextEmbedder: o.nextEmbedder,
    spaces: o.textEndpoint ? [await localTextEmbedder(o.textEndpoint)] : o.spaces,
    models: o.models,
    speech: o.speech,
    language: o.language,
    convertWith: o.convertWith,
    reranker: o.reranker,
    rerankWith: o.rerankWith,
    embedWords: o.embedWords,
    removeSecrets: o.removeSecrets,
    keys: config.keys,
    signingKeys: config.signingKeys,
    metricsKeys: config.metricsKeys,
    tokenLifetimeCeilingS: config.tokenLifetimeCeilingS,
    clockSkewS: config.clockSkewS,
    fields: config.fields,
    socket: o.socket,
    host: o.host === true ? "0.0.0.0" : o.host,
    port:
      o.port !== undefined
        ? parseCount("--port", o.port)
        : o.socket === undefined
          ? 7700
          : undefined,
    bodyLimit: o.bodyLimit === undefined ? undefined : parseCount("--body-limit", o.bodyLimit),
    cacheLimit: o.cacheLimit === undefined ? undefined : parseCount("--cache-limit", o.cacheLimit),
    bodyBudget: o.bodyBudget === undefined ? undefined : parseCount("--body-budget", o.bodyBudget),
    stopTimeoutMs:
      o.stopTimeout === undefined ? undefined : parseCount("--stop-timeout", o.stopTimeout),
    run: ownRun(o),
    blobSource,
    mcpForIndex: (index, state) =>
      mcpHttpHandler(() => ({
        folder: o.folder,
        index: async () => index,
        ...(allowedRoots.length > 0 && { allowedRoots }),
        ...folderOptions(o),
        state,
      })),
  });
  // Listening before the address is printed, so a stop sent once it is seen is never lost.
  const stopped = new Promise<void>((resolve) => {
    process.once("SIGINT", resolve);
    process.once("SIGTERM", resolve);
  });
  io.stdout(
    o.json ? `${JSON.stringify({ url: server.url })}\n` : `GroveIndex server at ${server.url}\n`,
  );
  for (const line of early) io.stdout(`${line}\n`);
  early = undefined;
  started.resolve(server);
  // Until then /readyz answers 503.
  const stopping = new AbortController();
  let warming = new AbortController();
  warms = () => {
    // After a takeover the server is made ready anew, and the calls before it end.
    warming.abort();
    warming = new AbortController();
    void keepWarming(
      server,
      (reason) => io.stderr(`The server is not ready: ${reason}\n`),
      AbortSignal.any([stopping.signal, warming.signal]),
    );
  };
  warms();
  await Promise.race([stopped, ended.promise]);
  process.off("SIGUSR2", told);
  stopping.abort();
  // Takes no new request, finishes those in progress up to the stop timeout, then exits.
  await server.close();
  stoppedServing = true;
}

/** One hit from a file or stdin: as `gidx find-public --json` prints it, or as find_public returns it (text under `shared`). */
async function hitFromFile(file: string): Promise<PublicHit> {
  let text: string;
  try {
    text = file === "-" ? readFileSync(0, "utf8") : await readFile(file, "utf8");
  } catch {
    throw invalid(
      `Cannot read the hit file "${file}".`,
      "Give a readable JSON file, or - for stdin.",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalid(
      `"${file}" is not JSON.`,
      "Give one element of `hits` from `gidx find-public --json`.",
    );
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw invalid(`"${file}" is not one hit.`, "Give one element of `hits`, not the whole result.");
  }
  const { shared, ...rest } = raw as Record<string, unknown>;
  const hit = {
    ...rest,
    ...(typeof shared === "object" && shared !== null ? (shared as object) : {}),
  } as Record<string, unknown>;
  for (const key of ["provider", "id", "landing", "licence", "attribution"]) {
    if (typeof hit[key] !== "string") throw invalid(`The hit's "${key}" must be a string.`);
  }
  return hit as unknown as PublicHit;
}

class DeviceCommand extends Command {
  requestedDevice?: Device;

  override createCommand(name?: string): Command {
    return new DeviceCommand(name);
  }

  override action(fn: Parameters<Command["action"]>[0]): this {
    return super.action((...args) => {
      const { device } = this.optsWithGlobals<{ device?: Device }>();
      if (device === "auto") askedForAccelerator();
      this.requestedDevice = device ?? currentDevice();
      // A folder find never indexes files. Only --like needs a media encoder.
      const shortQuery =
        !device && this.name() === "find" && !this.opts().like && selectedProvider() === "cuda";
      return withDevice(shortQuery ? "cpu" : this.requestedDevice, () => fn.apply(this, args));
    });
  }
}

export function globalOptions(io: Io) {
  const program = new DeviceCommand("gidx")
    .description(
      "Index and search images, audio, video and documents in a folder, podcast feeds and web pages, by words or by example.",
    )
    .version(packageVersion)
    .option("--folder <dir>", "the folder to index", process.cwd())
    .option("--index <dir>", "the local index's folder (default <folder>/.gidx)")
    .option("--collection <name>", 'the collection\'s name (default "default")')
    .option("--server <url>", "use the GroveIndex server at this URL")
    .option(
      "--server-key-env <name>",
      "environment variable holding the API key",
      DEFAULT_KEY_VARIABLE,
    )
    .option("--models <dir>", "where the models are kept")
    .addOption(
      new Option("--device <mode>", "local inference device (default auto)")
        .choices(["auto", "cpu"])
        .env("GROVEINDEX_DEVICE"),
    )
    .option(
      "--speech <id>",
      `the speech model: ${speechModelIds.join(" or ")} (default ${defaultSpeechModel}); gidx setup records it`,
    )
    .option(
      "--state <dir>",
      "GroveIndex's state directory: the feed cache, web captures and the browser choice (default GROVEINDEX_STATE, then the user cache folder)",
    )
    .option(
      "--embedder <name>",
      "siglip2, scripted, or a hosted <route>/<vendor>/<model>",
      "siglip2",
    )
    .option("--embedder-key-env <name>", "environment variable holding the hosted embedder's key")
    .option("--embedder-profile <name>", "the AWS profile for a bedrock embedder")
    .option("--embedder-dimension <n>", "the hosted embedder's vector dimension")
    .option("--embedder-region <region>", "the hosted embedder's region")
    .option(
      "--space <name>",
      "a hosted text space beside the image-text one: <route>/<vendor>/<model>",
    )
    .option("--space-key-env <name>", "environment variable holding the hosted space's key")
    .option("--space-dimension <n>", "the hosted space's vector dimension")
    .option("--space-region <region>", "the hosted space's region")
    .option(
      "--reranker <name>",
      "what reorders the best hits of a words search: none, bundled, gte-reranker-modernbert-base, or a hosted one as <route>/<vendor>/<model>, which gets the query and passages",
      "none",
    )
    .option(
      "--reranker-key-env <name>",
      "environment variable holding the hosted reranker's key (default AI_GATEWAY_API_KEY, OPENROUTER_API_KEY or CLOUDFLARE_API_TOKEN, by route)",
    )
    .option("--text-url <url>", "OpenAI-compatible local embeddings base URL, including /v1")
    .option("--text-model <name>", "model served at --text-url instead of Bekko")
    .option("--text-key-env <name>", "environment variable holding the text server's key")
    .option("--text-dimension <n>", "expected text vector length (default: probe the server)")
    .option("--allow-public-text", "allow sending text to a server outside the local network")
    .option(
      "--ffmpeg <path>",
      "the FFmpeg binary for video and for audio other than WAV (default GROVEINDEX_FFMPEG, then PATH)",
    )
    .option(
      "--scene-threshold <x>",
      "the scene-change threshold for video frames, 0 to 1 (default 0.4)",
      (t) => parseNumber("--scene-threshold", t),
    )
    .option("--frame-every <seconds>", "the longest gap between video frames (default 10)", (t) =>
      parseNumber("--frame-every", t),
    )
    .option(
      "--language <code>",
      "the collection's speech language (default: detected per document)",
    )
    .option(
      "--allow-retention",
      "let hosted embedders, converters and capture services be sent data under their service's own retention terms (retention: provider-terms)",
    )
    .option(
      "--no-embed-words",
      "never send a search's words to a hosted embedder unless the request asks (--embed-query)",
    )
    .option(
      "--remove-secrets",
      "replace known secrets in incoming text and search words with [secret]",
    )
    .option("--json", "print JSON")
    .exitOverride()
    .configureOutput({ writeOut: io.stdout, writeErr: () => {} });

  const hosted = (
    flag: string,
    name: string,
    keyEnv: [flag: string, value: string | undefined],
    profile: [flag: string, value: string | undefined] | undefined,
    dimension: [flag: string, value: string | undefined],
    region: string | undefined,
    allowRetention: boolean | undefined,
    inputs?: EmbedderInput[],
  ): Embedder => {
    const parts = name.split("/");
    if (parts.length !== 3 || parts.some((part) => part === "")) {
      throw invalid(
        `Unknown embedder "${name}" for ${flag}.`,
        `Use ${flag === "--space" ? "" : "siglip2, scripted, or "}<route>/<vendor>/<model>.`,
      );
    }
    const [route, vendor, model] = parts as [string, string, string];
    if (!(ROUTE_NAMES as readonly string[]).includes(route)) {
      throw invalid(`Unknown route "${route}".`, `Use one of: ${ROUTE_NAMES.join(", ")}.`);
    }
    if (profile === undefined) {
      if (keyEnv[1] === undefined) {
        throw invalid(`The hosted embedder ${name} needs ${keyEnv[0]}.`);
      }
    } else if ((keyEnv[1] === undefined) === (profile[1] === undefined)) {
      throw invalid(
        `The hosted embedder ${name} needs exactly one of ${keyEnv[0]} and ${profile[0]}.`,
      );
    }
    try {
      return hostedEmbedder({
        route: route as RouteName,
        vendor,
        model,
        key:
          keyEnv[1] !== undefined
            ? { keyEnv: keyEnv[1] }
            : { profile: (profile as [string, string])[1] },
        ...(dimension[1] !== undefined && { dimension: parseCount(dimension[0], dimension[1]) }),
        ...(region !== undefined && { region }),
        ...(inputs !== undefined && { inputs }),
        retention: allowRetention === true ? "provider-terms" : "zero",
      });
    } catch (e) {
      if (e instanceof GroveIndexError && e.details.option === "retention") {
        throw invalid(
          e.message,
          "--allow-retention accepts the service's retention terms in place of zero data retention.",
        );
      }
      throw e;
    }
  };

  const globals = (cmd: Command): Globals => {
    const g = cmd.optsWithGlobals<Globals>();
    if (g.server !== undefined && g.removeSecrets)
      throw invalid(
        "--remove-secrets cannot be used with --server.",
        "Enable it when starting gidx serve.",
      );
    if (g.index !== undefined && /^[a-z][a-z0-9+.-]*:\/\//i.test(g.index)) {
      throw invalid(
        `--index is the path of a folder, not "${g.index}".`,
        "To keep a copy of the folder in a bucket, give gidx serve --copy <s3 url>.",
      );
    }
    if (g.speech !== undefined && !isSpeechModel(g.speech)) {
      throw invalid(
        `Unknown speech model "${g.speech}".`,
        `Choose one of: ${speechModelIds.join(", ")}.`,
      );
    }
    if (
      g.textUrl !== undefined ||
      g.textModel !== undefined ||
      g.textKeyEnv !== undefined ||
      g.textDimension !== undefined ||
      g.allowPublicText
    ) {
      if (!g.textUrl || !g.textModel) throw invalid("Give both --text-url and --text-model.");
      if (
        g.server !== undefined ||
        g.space !== undefined ||
        (g.embedder !== "siglip2" && g.embedder !== "scripted")
      ) {
        throw invalid(
          "--text-url requires a local index and local media embedder without --space.",
        );
      }
      g.textEndpoint = {
        baseUrl: g.textUrl,
        model: g.textModel,
        keyEnv: g.textKeyEnv,
        dimension:
          g.textDimension === undefined
            ? undefined
            : parseCount("--text-dimension", g.textDimension),
        allowPublic: g.allowPublicText,
      };
    }
    const reranker = g.reranker as string | undefined;
    if (
      reranker !== undefined &&
      reranker !== "none" &&
      reranker !== "bundled" &&
      reranker !== GTE_RERANKER_MANIFEST.id
    ) {
      if (g.server !== undefined) throw invalid(`--reranker ${reranker} applies to a local index.`);
      try {
        g.rerankWith = hostedReranker(reranker as HostedRerankerName, {
          ...(g.rerankerKeyEnv !== undefined && { keyEnv: g.rerankerKeyEnv }),
          retention: g.allowRetention === true ? "provider-terms" : "zero",
        });
      } catch (e) {
        if (e instanceof GroveIndexError && e.details.option === "retention") {
          throw invalid(
            `The reranker ${reranker} keeps data under its service's own retention terms; pass --allow-retention.`,
            "--allow-retention accepts the service's retention terms in place of zero data retention.",
          );
        }
        throw e;
      }
    }
    const name: unknown = g.embedder;
    if (typeof name === "string" && name !== "siglip2" && name !== "scripted") {
      g.embedder = hosted(
        "--embedder",
        name,
        ["--embedder-key-env", g.embedderKeyEnv],
        ["--embedder-profile", g.embedderProfile],
        ["--embedder-dimension", g.embedderDimension],
        g.embedderRegion,
        g.allowRetention,
      );
    }
    const space: unknown = g.space;
    if (typeof space === "string") {
      if (g.server !== undefined) throw invalid("--space applies to a local index.");
      g.spaces = [
        hosted(
          "--space",
          space,
          ["--space-key-env", g.spaceKeyEnv],
          undefined,
          ["--space-dimension", g.spaceDimension],
          g.spaceRegion,
          g.allowRetention,
          // A text space: images, audio and video stay in the image-text space, even with a multimodal model.
          ["text"],
        ),
      ];
    }
    return {
      ...g,
      ...(g.frameEvery !== undefined && { frameEveryS: g.frameEvery }),
      ...(g.allowRetention === true && { retention: "provider-terms" as const }),
    };
  };
  return { program, globals, hosted };
}

export function build(io: Io, installBaseline = setup): Command {
  const { program, globals, hosted } = globalOptions(io);
  const reportJob = async (g: Globals, index: Index, id: string, wait: boolean) => {
    // To show a local index's job starts no work, which the command would then wait for.
    const shown = () =>
      index instanceof LocalIndex ? index.job(id, { start: false }) : index.job(id);
    const status = await (wait ? waitForJob(index, id) : shown());
    print(g, status, jobLines(status).join("\n"));
    if (wait) refuseFailed(status.errors);
  };
  const print = (g: Globals, data: unknown, readable: string): void =>
    io.stdout(g.json ? `${JSON.stringify(data)}\n` : `${readable}\n`);
  const sub = (name: string): Command => program.command(name).exitOverride();

  const parseJsonOption = (flag: string, json?: string) => {
    if (json === undefined) return;
    try {
      return JSON.parse(json);
    } catch {
      throw invalid(`Use valid JSON for ${flag}.`);
    }
  };
  type Restrictions = { collections?: string[]; baseFilter?: string; fieldTypes?: string };
  /** `--collection` chooses what a command works on; taken for a key's, it would leave the key open to all. */
  const openedBy = (o: { collections?: string[] }, cmd: Command) => {
    if (globals(cmd).collection !== undefined)
      throw invalid(
        "--collection does not say what a key or token opens.",
        "Give --collections <name>, once for each collection.",
      );
    return o.collections;
  };
  const restrictions = (o: Restrictions, cmd: Command) => ({
    collections: openedBy(o, cmd),
    baseFilter: parseJsonOption("--base-filter", o.baseFilter),
    fieldTypes: parseJsonOption("--field-types", o.fieldTypes),
  });
  const newKey = (name: string, description: string) =>
    sub(name)
      .description(description)
      .command("new")
      .exitOverride()
      .option(
        "--collections <name>",
        "a collection it opens (repeatable; default every one)",
        collect,
      )
      .option("--base-filter <json>", "array of structured filter terms")
      .option("--field-types <json>", "access field types");

  newKey("keys", "manage API keys")
    .description("print a bearer key and its server entry as JSON")
    .addOption(
      new Option("--scope <scope>", "what the key may do")
        .choices(["read", "write"])
        .default("read"),
    )
    .option("--label <text>", "configuration label", "")
    .action((o: Restrictions & { scope: "read" | "write"; label: string }, cmd: Command) => {
      const generated = createKey({ scope: o.scope, label: o.label, ...restrictions(o, cmd) });
      io.stdout(`${JSON.stringify(generated)}\n`);
    });

  sub("metrics-keys")
    .description("manage metrics credentials")
    .command("new")
    .exitOverride()
    .description("print a credential for /metrics and its server entry as JSON")
    .option("--label <text>", "configuration label", "")
    .action((o: { label: string }) => {
      io.stdout(`${JSON.stringify(createMetricsKey(o))}\n`);
    });

  newKey("signing-keys", "manage signing keys")
    .description("print a signing key and its public server entry as JSON")
    .requiredOption("--max-token-lifetime <seconds>", "the longest a token signed with it may last")
    .option("--expires-at <seconds>", "signing key expiry in Unix seconds")
    .action((o: Restrictions & { maxTokenLifetime: string; expiresAt?: string }, cmd: Command) => {
      const generated = createSigningKeyPair({
        ...restrictions(o, cmd),
        maxTokenLifetimeS: parseCount("--max-token-lifetime", o.maxTokenLifetime),
        expiresAt: o.expiresAt === undefined ? undefined : parseCount("--expires-at", o.expiresAt),
      });
      io.stdout(`${JSON.stringify(generated)}\n`);
    });

  sub("token")
    .description("mint a signed read token offline as JSON")
    .requiredOption("--private-key <file>", "Ed25519 private key PEM")
    .requiredOption("--key-id <id>", "the keyId of the signing key's entry")
    .requiredOption("--expires-at <seconds>", "token expiry in Unix seconds")
    .option(
      "--collections <name>",
      "a collection it opens (repeatable; default the signing key's)",
      collect,
    )
    .option("--filter <json>", "array of structured filter terms")
    .option("--sub <id>", "opaque user id")
    .option("--jti <id>", "token id")
    .action(
      async (
        o: {
          privateKey: string;
          keyId: string;
          expiresAt: string;
          collections?: string[];
          filter?: string;
          sub?: string;
          jti?: string;
        },
        cmd: Command,
      ) => {
        const collections = openedBy(o, cmd);
        const key = await readFile(o.privateKey, "utf8").catch(() => {
          throw invalid("Pass --private-key a readable Ed25519 PEM file.");
        });
        const token = await mintToken({
          privateKey: key,
          keyId: o.keyId,
          expiresAt: parseCount("--expires-at", o.expiresAt),
          collections,
          filter: parseJsonOption("--filter", o.filter),
          sub: o.sub,
          jti: o.jti,
        });
        io.stdout(`${JSON.stringify({ token })}\n`);
      },
    );

  sub("setup")
    .description("install and verify the whole local baseline")
    .option("--channel <name>", "capture web pages with an installed browser channel, e.g. chrome")
    .option("--connect <ws-endpoint>", "capture web pages with a remote Playwright browser server")
    .option("--cdp <url>", "capture web pages with a browser at this DevTools endpoint")
    .option("--rerank", "resume installing ModernBERT with CUDA in this models folder")
    .option("--no-rerank", "skip ModernBERT and remember this choice in the models folder")
    .option("--no-cuda", "skip NVIDIA downloads on Linux x64")
    .option("--no-local-models", "install FFmpeg and the browser alone")
    .action(async (o: SetupFlags, cmd: Command) => {
      const g = globals(cmd);
      const modelsDir = g.models ?? defaultModelsDir();
      const installsSpeech = o.localModels && g.reranker !== GTE_RERANKER_MANIFEST.id;
      checkNativeInstall(
        installsSpeech ? (g.speech ?? (await chosenSpeech(modelsDir))) : undefined,
      );
      const choice = {
        ...(o.channel !== undefined && { channel: o.channel }),
        ...(o.connect !== undefined && { connect: o.connect }),
        ...(o.cdp !== undefined && { connectOverCDP: o.cdp }),
      };
      const progress = g.json ? undefined : (m: string) => io.stderr(`${m}\n`);
      if (g.reranker === GTE_RERANKER_MANIFEST.id) {
        if (!o.localModels) throw invalid("Drop --no-local-models to install a local reranker.");
        if (g.speech !== undefined || Object.keys(choice).length > 0)
          throw invalid("Run gidx setup separately for --speech, --channel, --connect or --cdp.");
        const result = await setupModel({
          modelsDir,
          manifest: GTE_RERANKER_MANIFEST,
          ...(progress && { onProgress: progress }),
        });
        print(g, result, `${g.reranker}: installed in ${result.dir}`);
        return;
      }
      const done = await installBaseline(
        { ...g, cuda: o.cuda, rerank: o.rerank ?? "remembered" },
        progress,
        choice,
        {
          localModels: o.localModels,
        },
      );
      print(
        g,
        done,
        [
          ...Object.entries(done.pieces).map(([name, p]) => `${name}: ${pieceLine(p)}`),
          ...(done.gte
            ? [done.gte.warning ?? `${done.gte.id}: installed (16-bit weights, 300 MB)`]
            : []),
          `ready: ${done.ready}`,
          ...(done.pieces.cuda?.warning ? [done.pieces.cuda.warning] : []),
        ].join("\n"),
      );
    });

  const folderGlobals = (cmd: Command) => ({
    ...globals(cmd),
    converters: [mistralOcrConverter({ retention: "provider-terms", keyEnv: "MISTRAL_API_KEY" })],
  });
  const converterError = (e: unknown) => {
    if (e instanceof GroveIndexError && e.details.option === "retention") {
      throw invalid(
        `The converter ${String(e.details.converter)} sends documents under the service's own retention terms; pass --allow-retention.`,
        "--allow-retention accepts the service's retention terms in place of zero data retention.",
      );
    }
    throw e;
  };

  sub("index")
    .description(
      "index the folder, podcast feeds with --feed or --opml, or the web pages a URL file or sitemap lists",
    )
    .argument("[folder]", "the folder, as --folder (default --folder)")
    .option("--rebuild", "embed everything again, and capture every page again")
    .option("--feed <url>", "a podcast feed to index instead of the folder (repeatable)", collect)
    .option("--opml <file>", "an OPML file listing podcast feeds to index instead of the folder")
    .option("--url-file <file>", "index the pages this file lists, one URL per line")
    .option("--sitemap <url>", "index the pages this sitemap lists")
    .option("--ignore-robots", "index pages robots.txt disallows")
    .option(
      "--capture-with <id>",
      "the service that captures the pages, which is sent their addresses; the only way one runs",
    )
    .option("--dry-run", "with --capture-with: count the pages to capture and their price only")
    .addOption(convertWithOption())
    .option("--no-wait", "return the jobs a server queued instead of waiting for them")
    .action(
      async (
        folder: string | undefined,
        o: {
          wait: boolean;
          rebuild?: boolean;
          feed?: string[];
          opml?: string;
          urlFile?: string;
          sitemap?: string;
          ignoreRobots?: boolean;
          captureWith?: string;
          dryRun?: boolean;
          convertWith?: string[];
        },
        cmd: Command,
      ) => {
        const g = { ...folderGlobals(cmd), ...(folder !== undefined && { folder }) };
        const web = o.urlFile !== undefined || o.sitemap !== undefined;
        const feeds = o.feed !== undefined || o.opml !== undefined;
        if (web && folder !== undefined) {
          throw invalid("Give a folder or --url-file/--sitemap, not both.");
        }
        if (web && feeds) {
          throw invalid("Give --feed/--opml or --url-file/--sitemap, not both.");
        }
        validateIgnoreRobots(o.ignoreRobots, web, "cli");
        if (!web && o.captureWith !== undefined) {
          throw invalid("--capture-with needs --url-file or --sitemap.");
        }
        if (o.dryRun && o.captureWith === undefined) {
          throw invalid("--dry-run needs --capture-with.");
        }
        const service = o.captureWith === undefined ? undefined : namedService(o.captureWith);
        if (o.convertWith !== undefined && (web || feeds)) {
          throw invalid(
            "--convert-with converts a folder's documents.",
            "Drop --feed, --opml, --url-file and --sitemap.",
          );
        }
        if (!web && !feeds && !g.server) {
          await checkFolder(g.folder);
          // LanceDB reads its filter on first load. Repeated vectors can leave clusters empty.
          process.env.LANCEDB_LOG ??=
            "warn,lance_index::vector::kmeans=error,lance::index::vector::builder=error";
        }
        const opened = await openSurfaceIndex(g);
        try {
          const index = !o.rebuild && !o.dryRun ? await receiveMissing(opened) : opened;
          if (web) {
            const capture = surfaceCapture(g);
            const options = {
              ...(o.urlFile !== undefined && { urlFile: o.urlFile }),
              ...(o.sitemap !== undefined && { sitemap: o.sitemap }),
              ...(o.rebuild && { rebuild: true }),
              ...(o.ignoreRobots && { ignoreRobots: true }),
              ...(g.state !== undefined && { state: g.state }),
              ...(g.models !== undefined && { models: g.models }),
              ...(service !== undefined
                ? { captureWith: service }
                : capture !== undefined && { capture }),
              ...(g.allowRetention === true && { retention: "provider-terms" as const }),
            };
            const skippedLines = (skipped: { url: string; reason: string }[]) =>
              skipped.map((s) => `skipped: ${s.url} (${s.reason})`);
            if (o.dryRun) {
              const r = await pendingWeb(index, options);
              const { service: id, pages, price } = r.capture as CaptureForecast;
              const cost = price === "unknown" ? "at an unknown price" : `for $${price.usd}`;
              print(
                g,
                r,
                [`to capture: ${pages} pages with ${id} ${cost}`, ...skippedLines(r.skipped)].join(
                  "\n",
                ),
              );
              return;
            }
            const r = await indexWeb(index, { ...options, ...(!o.wait && { wait: false }) }).catch(
              (e: unknown) => {
                if (e instanceof GroveIndexError && e.details.option === "retention") {
                  throw invalid(
                    `The capture service ${String(e.details.service)} is sent page addresses under its own retention terms; pass --allow-retention.`,
                    "--allow-retention accepts the service's retention terms in place of zero data retention.",
                  );
                }
                throw e;
              },
            );
            print(
              g,
              r,
              [
                ...("jobs" in r
                  ? []
                  : [
                      `indexed: ${r.written} written, ${r.removed} removed, ${r.embeddedImages} images and ${r.embeddedTexts} texts embedded`,
                    ]),
                ...skippedLines(r.skipped),
                ...queuedLines(r),
              ].join("\n"),
            );
            refuseFailed("errors" in r ? r.errors : []);
            return;
          }
          const r = feeds
            ? await indexFeeds(index, {
                ...(o.rebuild && { rebuild: true }),
                ...(!o.wait && { wait: false }),
                ...folderOptions(g),
                ...(o.feed !== undefined && { feeds: o.feed }),
                ...(o.opml !== undefined && { opml: o.opml }),
              })
            : await indexFolder(index, g.folder, {
                ...(o.rebuild && { rebuild: true }),
                ...(!o.wait && { wait: false }),
                ...folderOptions(g),
              }).catch(converterError);
          print(
            g,
            r,
            [
              ...("jobs" in r
                ? []
                : [
                    `indexed: ${r.written} written, ${r.removed} removed, ${r.embeddedImages} images, ${r.embeddedAudio} audio windows and ${r.embeddedTexts} texts embedded, ${Math.round(r.transcribedS)} s transcribed`,
                  ]),
              ...(r.leftOut ?? []).map((item) => {
                if ("path" in item) return `left out: ${item.path} (${item.reason})`;
                const { id, field, reason } = item;
                return `left out: ${id}${field === undefined ? "" : " (" + field + ")"}: ${reason}`;
              }),
              ...queuedLines(r),
            ].join("\n"),
          );
          refuseFailed("errors" in r ? r.errors : []);
        } finally {
          await closeIndex(opened);
        }
      },
    );

  sub("put")
    .description("index documents by id: markdown with frontmatter, JSON, or JSONL")
    .argument("[file]", "the file to read; standard input when absent or -")
    .option("--id <id>", "the id of a markdown document")
    .option("--format <name>", `map a tool result: ${PUT_FORMATS.join(", ")}`)
    .option("--transcriber <id>", "a paid or off-machine transcriber allowed to run on the audio")
    .option("--url <url>", "have the index fetch the document from this https URL (needs --id)")
    .option("--media-type <type>", "the media type of the document at --url")
    .option("--no-wait", "return the job instead of waiting for it")
    .action(
      async (
        file: string | undefined,
        o: {
          id?: string;
          format?: string;
          transcriber?: string;
          url?: string;
          mediaType?: string;
          wait: boolean;
        },
        cmd: Command,
      ) => {
        const g = globals(cmd);
        const options = o.transcriber === undefined ? {} : { transcriber: o.transcriber };
        if (o.url !== undefined || o.mediaType !== undefined) {
          const { id, url, mediaType } = o;
          if (file !== undefined || o.format !== undefined || !url || !id || !mediaType)
            throw invalid("Give --url with --id and --media-type, and no file or --format.");
          const index = await openSurfaceIndex(g);
          try {
            if (!index.submit) throw invalid("This index has no ingest jobs.");
            const { job } = await index.submit({ documents: { id, url, mediaType }, ...options });
            await reportJob(g, index, job, o.wait);
          } finally {
            await closeIndex(index);
          }
          return;
        }
        if (o.format !== undefined) {
          if (!(PUT_FORMATS as readonly string[]).includes(o.format)) {
            throw invalid(
              `Unknown format "${o.format}".`,
              `Choose one of: ${PUT_FORMATS.join(", ")}.`,
            );
          }
          if (o.id !== undefined) throw invalid("--id does not go with --format.");
        }
        let body: string;
        if (file === undefined || file === "-") {
          body = await (io.stdin ?? readStdin)();
        } else {
          try {
            body = await readFile(file, "utf8");
          } catch (e) {
            throw invalid(`Cannot read "${file}".`, (e as NodeJS.ErrnoException).code);
          }
        }
        let documents: PutDocument[];
        if (o.format === undefined) {
          documents = parsePutBody(body, o.id);
        } else {
          let json: unknown;
          try {
            json = JSON.parse(body);
          } catch (e) {
            throw invalid(`The body is not valid JSON: ${(e as Error).message}`);
          }
          documents = await fromFormat(o.format as PutFormat, json);
        }
        const index = await openSurfaceIndex(g);
        try {
          await receiveMissing(
            index,
            documents.map((d) => d.id),
          );
          const r = await index.put(documents, options);
          if ("job" in r) return await reportJob(g, index, r.job, o.wait);
          print(
            g,
            r,
            [
              `put: ${r.writtenIds.length} written, ${r.unchangedIds.length} unchanged`,
              ...unreadLines(r.unread),
            ].join("\n"),
          );
        } finally {
          await closeIndex(index);
        }
      },
    );

  sub("job")
    .description("show an ingest job, or pause, resume or cancel it")
    .argument("<id>")
    .option("--pause", "stop after the documents in progress")
    .option("--resume", "continue a paused job")
    .option("--cancel", "end it; documents already indexed stay")
    .option("--wait", "wait until it ends, continuing a local index's unfinished jobs")
    .action(
      async (
        id: string,
        o: { pause?: boolean; resume?: boolean; cancel?: boolean; wait?: boolean },
        cmd: Command,
      ) => {
        const actions = (["pause", "resume", "cancel"] as const).filter((action) => o[action]);
        if (actions.length > 1) throw invalid("Give one of --pause, --resume and --cancel.");
        const g = globals(cmd);
        const index = await openSurfaceIndex(g);
        try {
          if (actions[0]) await index.controlJob(id, actions[0]);
          if (o.wait && index instanceof LocalIndex) await index.jobs();
          await reportJob(g, index, id, o.wait === true);
        } finally {
          await closeIndex(index);
        }
      },
    );

  const reindex = sub("reindex").description(
    "change a folder's or server's embedders without a gap: show the plan, start, switch, go back or finish",
  );
  const reindexing: Record<ReindexAction, string> = {
    start:
      "build the index for the next embedder beside the one in use, and switch once it is whole",
    switch:
      "switch although documents are missing; searches do not find their media until it is sent",
    back: "go back to the embedder from before the switch",
    finish: "drop the table that searches no longer read; there is no way back after it",
  };
  for (const [action, what] of Object.entries(reindexing)) reindex.option(`--${action}`, what);
  reindex.addOption(convertWithOption()).option("--cancel", "give up a stopped folder build");
  reindex.action(async (o: Partial<Record<ReindexAction | "cancel", true>>, cmd: Command) => {
    const actions = REINDEX_ACTIONS.filter((action) => o[action]);
    if (actions.length + Number(!!o.cancel) > 1)
      throw invalid("Give one of --start, --switch, --back, --cancel and --finish.");
    const g = folderGlobals(cmd);
    if (g.server === undefined) {
      const result = await reindexFolder(g, o.cancel ? "cancel" : actions[0], (line) => {
        if (!g.json) io.stdout(line + "\n");
      }).catch(converterError);
      const lines =
        "spaces" in result && !result.job ? planLines(result) : reindexLines(result, true);
      if (result.syncPending)
        lines.push(
          "Folder sync pending. Run gidx reindex --start with the same folder and target options to resume.",
        );
      if (result.missing)
        lines.push(
          "To switch without missing media, run gidx reindex --switch with the same options. After the switch, send it again with gidx put, gidx index --feed or gidx index --url-file.",
        );
      print(g, result, lines.join("\n"));
      return;
    }
    if (o.cancel) throw invalid("For a server, use gidx job <id> --cancel.");
    if (g.convertWith) throw invalid("--convert-with applies to a folder build.");
    const client = new GroveIndexClient({ url: g.server, key: serverKey(g.serverKeyEnv) });
    if (actions[0]) {
      const status = await client.controlReindex(actions[0]);
      print(g, status, reindexLines(status).join("\n"));
    } else {
      const plan = await client.reindex();
      print(g, plan, (plan.job ? reindexLines(plan) : planLines(plan)).join("\n"));
    }
  });

  for (const operation of ["patch", "remove"]) {
    const command = sub(operation)
      .description(
        operation === "patch"
          ? "set declared fields on documents of any origin"
          : "remove documents you put, or the whole collection",
      )
      .argument("[ids...]", "document ids")
      .option("--where <expr>", "a declared field filter instead of ids (repeatable)", collect);
    if (operation === "patch") command.requiredOption("--fields <json>", "declared fields to set");
    else command.option("--all", "every document of the collection, indexed files included");
    command.action(
      async (ids: string[], o: { where?: string[]; fields?: string; all?: true }, cmd: Command) => {
        if (o.all) checkAllAlone(ids.length ? { ...o, ids } : o);
        else if ([ids.length > 0, o.where !== undefined].filter(Boolean).length !== 1)
          throw invalid(
            operation === "patch"
              ? "Give either document ids or --where."
              : "Give document ids, --where or --all.",
          );
        const g = globals(cmd);
        const index = await openSurfaceIndex(g);
        try {
          const selector = o.where
            ? { filter: parseWhere(o.where, (await index.describe()).fields) }
            : ids;
          if (operation === "patch") {
            const r = await index.patch(selector, parseJsonOption("--fields", o.fields));
            print(g, r, `patched: ${r.patched}${r.queued ? `, and ${r.queued} still queued` : ""}`);
          } else {
            const r = await index.remove(o.all ? { all: true } : selector);
            print(
              g,
              r,
              `removed: ${r.removed}${r.queued ? `, and ${r.queued} still queued` : ""}${r.job ? `\nnot yet in the index's copy in the bucket: job ${r.job} is done once it is` : ""}`,
            );
          }
        } finally {
          await closeIndex(index);
        }
      },
    );
  }

  sub("erase")
    .description("delete every copy of removed documents now, without waiting for running searches")
    .action(async (_o, cmd: Command) => {
      const g = globals(cmd);
      const index = await openSurfaceIndex(g);
      try {
        if (!(index instanceof LocalIndex))
          throw invalid("A server does this on its own; `gidx status` says when it is done.");
        const r = await index.finishRemoval({ now: true });
        print(
          g,
          r,
          r.complete
            ? "every copy is gone"
            : r.rebuild
              ? `copies can be left in the tables of earlier embedders: rebuild ${r.rebuild.join(", ")}`
              : `copies are left${r.since ? ` from ${r.since}` : ""}${r.error ? `: ${r.error.message}` : ""}`,
        );
      } finally {
        await closeIndex(index);
      }
    });

  sub("get")
    .description("read a stored document by id")
    .argument("<id>")
    .option("--where <expr>", "a field filter (repeatable)", collect)
    .option("--text", "with its text, up to 200,000 characters")
    .option("--offset <n>", "where in the text to start; implies --text")
    .action(async (id: string, o: { where?: string[]; text?: true; offset?: string }, cmd) => {
      const g = globals(cmd);
      const index = await openSurfaceIndex(g, { readOnly: true });
      try {
        const offset = o.offset === undefined ? undefined : parseCount("--offset", o.offset);
        const doc = await index.get({
          id,
          ...(o.where && { where: o.where }),
          ...((o.text || offset !== undefined) && { text: { limit: MAX_TEXT, offset } }),
        });
        print(g, doc, JSON.stringify(doc, null, 2));
      } finally {
        await closeIndex(index);
      }
    });

  sub("list")
    .description("read a page of stored documents in id order")
    .option("--where <expr>", "a field filter (repeatable)", collect)
    .option("--limit <n>", "page size")
    .option("--offset <n>", "documents to skip")
    .action(async (o: { where?: string[]; limit?: string; offset?: string }, cmd: Command) => {
      const g = globals(cmd);
      const index = await openSurfaceIndex(g, { readOnly: true });
      try {
        const page = await index.list({
          ...(o.where && { where: o.where }),
          ...(o.limit !== undefined && { limit: parseCount("--limit", o.limit) }),
          ...(o.offset !== undefined && { offset: parseCount("--offset", o.offset) }),
        });
        print(g, page, JSON.stringify(page, null, 2));
      } finally {
        await closeIndex(index);
      }
    });

  sub("find")
    .description("find documents by words, by example files, or both")
    .argument("[words...]", "words to search for")
    .option("--like <file>", "an example image or audio file (repeatable)", collect)
    .option("--like-id <id>", "an indexed document as an example (repeatable)", collect)
    .option("--where <expr>", "a field filter (repeatable)", collect)
    .option("--limit <n>", "the most hits to return")
    .option("--per-value <field=n>", "keep the best n hits per value of a declared field")
    .option("--passages <n>", "print up to this many matching passages per hit, 1 to 20")
    .option("--context <n>", "print up to this many characters of text around each hit's matches")
    .option(
      "--embed-query",
      "also send an example image or recording to a hosted embedder (the words go by default)",
    )
    .option("--no-embed-query", "send nothing of this search to a hosted embedder")
    .action(
      async (
        words: string[],
        o: {
          like?: string[];
          likeId?: string[];
          where?: string[];
          limit?: string;
          perValue?: string;
          passages?: string;
          context?: string;
          embedQuery?: boolean;
        },
        cmd: DeviceCommand,
      ) => {
        const g = globals(cmd);
        const like: Example[] = [
          ...(await Promise.all((o.like ?? []).map((f) => exampleFromFile(f, folderOptions(g))))),
          ...(o.likeId ?? []).map((id) => ({ id })),
        ];
        if (words.length === 0 && like.length === 0) {
          throw invalid("Give words, --like or --like-id to find by.");
        }
        const query: FindQuery = {
          ...(words.length > 0 && { words: words.join(" ") }),
          ...(like.length > 0 && { like }),
          ...(o.where !== undefined && { where: o.where }),
          ...(o.limit !== undefined && { limit: parseCount("--limit", o.limit) }),
          ...(o.passages !== undefined && { passages: parseCount("--passages", o.passages) }),
          ...(o.context !== undefined && { context: parseCount("--context", o.context) }),
          ...(o.embedQuery !== undefined && { embedQuery: o.embedQuery }),
        };
        if (o.perValue !== undefined) {
          const [field, count, extra] = o.perValue.split("=");
          if (!field || !count || extra !== undefined)
            throw invalid("Expected --per-value field=n.");
          query.perValue = { field, limit: parseCount("--per-value", count) };
        }
        // a query sent under "provider-terms" is recorded in the index, so the index opens writable
        const index = await openSurfaceIndex(g, {
          oneShot: "find",
          rerankerDevice: cmd.requestedDevice,
          readOnly: !(o.embedQuery !== false && g.allowRetention === true),
        });
        try {
          const r = await index.find(query);
          const lines = r.hits.flatMap((h) => {
            const moment = momentOf(h.anchor);
            const label = moment ?? (h.view !== undefined && h.view !== "" ? h.view : undefined);
            const where = label === undefined ? "" : `  ${h.media} ${label}`;
            const passages = (h.passages ?? []).map((p) => {
              const at = momentOf(p.anchor) ?? p.view;
              const text = p.text === undefined ? "" : `: ${p.text.replace(/\s+/g, " ")}`;
              return `   ${p.media} ${at}`.trimEnd() + text;
            });
            const context = (h.context ?? []).flatMap(({ text }) => [
              "",
              ...text.split("\n").map((line) => `   ${line}`.trimEnd()),
            ]);
            if (context.length > 0) context.push("");
            return [`${h.rank}. ${h.id}  ${h.score.toFixed(4)}${where}`, ...passages, ...context];
          });
          // Only an index a source writes to can be brought up to date by `gidx index`.
          if (r.indexes.some((i) => !i.fresh && (i.builtFrom !== null || i.fromSource === true)))
            lines.push("note: the index is stale; run `gidx index`.");
          if (r.pendingVectors)
            lines.push(`note: documents waiting for vectors: ${r.pendingVectors}`);
          if (r.nextCursor !== undefined) lines.push("note: there are more hits; raise --limit.");
          for (const s of r.spacesLeftOut ?? [])
            lines.push(
              `note: ${s.space} left out of the ${s.input === "words" ? "words" : "example"} (${s.reason})`,
            );
          print(g, r, lines.join("\n"));
        } finally {
          await closeIndex(index);
        }
      },
    );

  sub("find-public")
    .description(
      "search public images, sounds and videos by words, ranked here; keyed and paid providers only when named with --provider",
    )
    .argument("<words...>", "words to search for")
    .option("--media <kind>", "image, audio or video", "image")
    .option("--like <file>", "an example image or sound file; it only re-ranks")
    .option("--provider <id>", "a provider to call (repeatable)", collect)
    .option("--licence <code>", "a licence to keep (repeatable)", collect)
    .option("--limit <n>", "the most hits to return")
    .option("--dry-run", "report the requests that would be made, and make none")
    .option(
      "--embed-query",
      "with a hosted embedder, send it the words, thumbnails and example image to rank them",
    )
    .action(
      async (
        words: string[],
        o: {
          media: string;
          like?: string;
          provider?: string[];
          licence?: string[];
          limit?: string;
          dryRun?: boolean;
          embedQuery?: boolean;
        },
        cmd: Command,
      ) => {
        const g = globals(cmd);
        if (g.server !== undefined) {
          throw invalid("find-public runs on this machine.", "Drop --server.");
        }
        if (o.media !== "image" && o.media !== "audio" && o.media !== "video") {
          throw invalid(`--media is ${o.media}.`, "Use image, audio or video.");
        }
        const like =
          o.like === undefined ? undefined : await exampleFromFile(o.like, folderOptions(g));
        const query: PublicQuery = {
          words: words.join(" "),
          media: o.media,
          ...(like !== undefined && { like: like as PublicQuery["like"] }),
          ...(o.provider !== undefined && { providers: o.provider }),
          ...(o.licence !== undefined && { licences: o.licence as PublicLicence[] }),
          ...(o.limit !== undefined && { limit: parseCount("--limit", o.limit) }),
          ...(o.dryRun && { dryRun: true }),
          ...(o.embedQuery && { embedQuery: true }),
        };
        const r = await publicSurface(g).search(query);
        const lines: string[] = [];
        if (r.dryRun) {
          for (const p of r.planned) {
            lines.push(
              `${p.provider}${p.paid ? " (paid)" : ""}: ${p.search} search, up to ${p.thumbnails} thumbnails${p.previews > 0 ? `, up to ${p.previews} previews` : ""}`,
            );
          }
          lines.push(`planned calls: ${r.plannedCalls}`);
        }
        lines.push(
          ...r.hits.flatMap((h) => [
            `${h.rank}. [${h.provider}] ${h.title}  ${h.licence}${h.licenceVersion ? ` ${h.licenceVersion}` : ""}${h.duration !== undefined ? `  ${h.duration}s` : ""}  ${h.landing}`,
            `   ${h.attribution}`,
            ...(h.credit !== undefined ? [`   ${h.credit}`] : []),
          ]),
        );
        for (const c of r.calls) {
          if (c.error !== undefined || c.status === null || c.status < 200 || c.status > 299) {
            const what = [c.status ?? undefined, c.error].filter((x) => x !== undefined).join(" ");
            lines.push(`note: ${c.provider} ${c.purpose} ${what}`);
          }
        }
        if (r.paidCalls > 0) lines.push(`paid calls: ${r.paidCalls}`);
        print(g, r, lines.join("\n"));
      },
    );

  sub("save-public")
    .description(
      "copy a public hit into the folder with its licence and attribution, then index it",
    )
    .argument(
      "<hit>",
      "a JSON file holding one hit as `gidx find-public --json` prints it, or - for stdin",
    )
    .addOption(convertWithOption())
    .action(async (file: string, _o, cmd: Command) => {
      const g = folderGlobals(cmd);
      if (g.server !== undefined) {
        throw invalid("save-public copies into this machine's folder.", "Drop --server.");
      }
      const hit = await hitFromFile(file);
      const saved = await publicSurface(g).save(hit).catch(converterError);
      const { indexed } = saved;
      const { licence, attribution } = saved.fields;
      print(
        g,
        saved,
        `saved ${saved.id}\nlicence: ${licence}\n${attribution}\nindexed: ${indexed.written} written, ${indexed.removed} removed`,
      );
    });

  sub("outliers")
    .description("rank documents by distance from the rest, most distant first")
    .argument("<ids...>", "document ids")
    .action(async (ids: string[], _o, cmd: Command) => {
      const g = globals(cmd);
      const index = await openSurfaceIndex(g, { readOnly: true });
      try {
        const r = await index.outliers({ ids });
        print(g, r, r.ranking.map((x) => `${x.id}  ${x.distance.toFixed(4)}`).join("\n"));
      } finally {
        await closeIndex(index);
      }
    });

  sub("warm")
    .description("open existing tables and load query models")
    .action(async (_o, cmd: Command) => {
      const g = globals(cmd);
      const index = await openSurfaceIndex(g, { readOnly: true });
      try {
        print(g, await index.warm(), "warmed");
      } finally {
        await closeIndex(index);
      }
    });

  sub("status")
    .description("show the index's state")
    .option(
      "--check-drift",
      "re-embed each hosted space's canary and report the cosine; sends the canary text to each hosted service",
    )
    .addOption(convertWithOption())
    .action(async (o: { checkDrift?: boolean }, cmd: Command) => {
      const g = folderGlobals(cmd);
      const native = g.server === undefined ? nativeStatus() : undefined;
      const report = native?.report;
      const lines = report
        ? [...report.missingNative.map((part) => `${part}: missing`), report.hint]
        : [];
      const unavailable = () =>
        print(
          g,
          { ...report, reranker: { name: "none", reason: "local index unavailable" } },
          [...lines, "MCP reranker: none (local index unavailable)"].join("\n"),
        );
      if (native?.missingLance) return unavailable();
      let index: Index;
      try {
        index = await openSurfaceIndex(g, { readOnly: true, oneShot: "status" });
      } catch (error) {
        if (report && error instanceof GroveIndexError && error.code === "model_missing")
          return unavailable();
        throw error;
      }
      try {
        const s = await folderStatus(index, g.folder, {
          ...folderOptions(g),
          ...(o.checkDrift === true && { checkDrift: true }),
        });
        if (!g.server)
          s.reranker = await lastMcpReranker({
            ...g,
            reranker:
              program.getOptionValueSource("reranker") === "default" ? undefined : g.reranker,
          });
        const baseline = s.backend === "server" ? undefined : s.baseline;
        print(
          g,
          { ...s, ...report },
          [
            ...lines,
            `collection: ${s.collection}`,
            `backend: ${s.backend}`,
            ...(s.reranker
              ? [
                  `MCP reranker: ${s.reranker.name}${s.reranker.reason ? " (" + s.reranker.reason + ")" : ""}`,
                ]
              : []),
            ...(s.removeSecrets ? ["removeSecrets: true"] : []),
            ...(s.format
              ? [
                  `formatVersion: ${s.format.formatVersion}`,
                  `groveIndexVersion: ${s.format.groveIndexVersion}`,
                  `lanceVersion: ${s.format.lanceVersion}`,
                ]
              : []),
            `embedder: ${s.embedder.id} ${s.embedder.revision}`,
            `documents: ${s.documents}`,
            ...(s.pendingVectors ? [`pendingVectors: ${s.pendingVectors}`] : []),
            ...(s.reindex ? reindexLines(s.reindex) : []),
            ...(s.newerWork
              ? [
                  `waiting for a newer GroveIndex: ${s.newerWork.documents} documents, queued in format ${s.newerWork.formats.join(", ")}`,
                ]
              : []),
            ...(s.disk ? ["the disk is almost full: make room, or saves will fail"] : []),
            ...Object.entries(s.server ?? {}).map(([name, value]) => `server ${name}: ${value}`),
            ...(s.removal?.since
              ? [`copies left of what was removed since ${s.removal.since}`]
              : s.removal && !s.removal.complete && !s.removal.rebuild
                ? ["copies left of removed documents"]
                : []),
            ...(s.removal?.error ? [s.removal.error.message] : []),
            ...(s.removal?.rebuild
              ? [`left in the tables of earlier embedders: rebuild ${s.removal.rebuild.join(", ")}`]
              : []),
            ...(s.removal?.backups ?? []).map(
              ({ id, until }) =>
                `snapshot ${id} can still hold removed documents${until ? ` until ${until}` : ""}`,
            ),
            ...(s.removal?.backupsUnread
              ? ["the snapshots could not be read: any may hold removed documents"]
              : []),
            ...(s.backup?.last ? [`last snapshot: ${s.backup.last.at}`] : []),
            ...(s.backup?.error ? [`the last snapshot failed: ${s.backup.error.message}`] : []),
            `fresh: ${s.fresh}`,
            ...(s.hidden
              ? [
                  `left out: ${s.hidden.files} files and ${s.hidden.folders} folders whose names start with a dot`,
                ]
              : []),
            ...(s.heardOtherwise ? heardLines(s.heardOtherwise) : []),
            `builtFrom: ${s.builtFrom === null ? "none" : JSON.stringify(s.builtFrom)}`,
            ...(s.retention ?? []).map((r) => `retention ${r.kind} ${r.id}: ${r.retention}`),
            ...(s.captureServices ?? []).map(
              (c) =>
                `capture service ${c.id}: ${c.leavesMachine ? "page addresses leave this machine" : "local"}${c.retention ? `, retention ${c.retention}` : ""}`,
            ),
            ...(s.drift ?? []).map((d) =>
              d.cosine === null
                ? `drift ${d.space}: no canary stored yet`
                : `drift ${d.space}: cosine ${d.cosine.toFixed(6)}`,
            ),
            ...(s.cuda !== undefined
              ? [`CUDA in models folder: ${s.cuda ? "installed" : "not installed"}`]
              : []),
            ...(s.cudaMedia !== undefined
              ? [`CUDA for pictures and sounds: ${s.cudaMedia ? "available" : "unavailable"}`]
              : []),
            ...Object.entries(s.providers ?? {}).map(
              ([name, provider]) => `provider ${name}: ${provider ?? "unknown"}`,
            ),
            ...Object.entries(baseline?.pieces ?? {}).map(([name, p]) =>
              p.installed
                ? `baseline ${name}: installed`
                : `baseline ${name}: missing (run gidx setup)`,
            ),
            ...(baseline ? [`speech model: ${baseline.pieces.speech.title}`] : []),
            ...(s.localEndpoint
              ? [
                  `${s.localEndpoint.local ? "local" : "public"} text: ${s.localEndpoint.host} ${s.localEndpoint.model} (${s.localEndpoint.dimension} dimensions)`,
                ]
              : baseline
                ? [`local text: ${baseline.pieces.text.title} ${baseline.pieces.text.version}`]
                : []),
            ...(s.decoders ?? []).map((d) =>
              d.found
                ? `decoder ${d.name}: ${d.path ?? "built in"}`
                : `decoder ${d.name}: missing (${d.formats} are indexed by text and fields)`,
            ),
            ...(s.conversion?.missing ?? []).map(
              (m) =>
                `converter ${m.converter}: missing ${m.peer}@${m.version} (install: ${m.install})`,
            ),
            ...(s.conversion?.warnings ?? []).map(
              (w) => `warning ${w.id}: ${w.code}: ${w.message}`,
            ),
            ...(s.conversion?.stale ?? []).map((x) => `stale ${x.id}: ${x.reason}: ${x.message}`),
          ].join("\n"),
        );
      } finally {
        await closeIndex(index);
      }
    });

  sub("collections")
    .description("list an index's collections")
    .action(async (_o, cmd: Command) => {
      const g = globals(cmd);
      let collections: CollectionInfo[];
      if (g.server !== undefined) {
        const client = new GroveIndexClient({ url: g.server, key: serverKey(g.serverKeyEnv) });
        collections = await client.collections();
      } else {
        collections = await listCollections({ dir: indexFolderOf(g) });
      }
      print(
        g,
        { collections },
        collections.length === 0
          ? "no collections"
          : collections
              .map(
                (c) =>
                  `${c.name}  ${c.documents} documents  spaces ${c.spaces.map((s) => `${s.id}@${s.revision}`).join(", ")}  builtFrom ${c.builtFrom === null ? "none" : JSON.stringify(c.builtFrom)}`,
              )
              .join("\n"),
      );
    });

  const snapshotLine = (s: Snapshot) =>
    `${s.id}  taken ${s.at}  kept until ${s.until}  ${s.bytes} bytes${s.scheduled ? "  scheduled" : ""}`;
  const serverOf = (g: Globals) => {
    if (g.server === undefined)
      throw invalid("A server takes the snapshots of its index.", "Add --server <url>.");
    return new GroveIndexClient({ url: g.server, key: serverKey(g.serverKeyEnv) });
  };

  sub("snapshot")
    .description("have a server keep the present state of its index in its backup place")
    .option("--keep <time>", "how long to keep it, such as 90d (default the server's setting)")
    .action(async (o: { keep?: string }, cmd: Command) => {
      const g = globals(cmd);
      const client = serverOf(g);
      const id = await client.takeSnapshot(
        o.keep === undefined ? {} : { keepDays: parseDuration("--keep", o.keep) / UNITS.d },
      );
      for (;;) {
        const { snapshots, making, error } = await client.snapshots();
        const taken = snapshots.find((s) => s.id === id);
        if (taken) return print(g, taken, snapshotLine(taken));
        if (making !== id)
          throw new GroveIndexError("unavailable", `Snapshot ${id} was not finished.`, {
            ...(error && { hint: error.message }),
          });
        await sleep(1_000);
      }
    });

  sub("snapshots")
    .description("list the snapshots of a server's index, or delete one")
    .option("--delete <id>", "delete this one before its time")
    .action(async (o: { delete?: string }, cmd: Command) => {
      const g = globals(cmd);
      const client = serverOf(g);
      if (o.delete !== undefined) {
        await client.deleteSnapshot(o.delete);
        return print(g, { id: o.delete }, `deleted: ${o.delete}`);
      }
      const all = await client.snapshots();
      print(
        g,
        all,
        [
          ...(all.making ? [`being taken: ${all.making}`] : []),
          ...(all.snapshots.length ? all.snapshots.map(snapshotLine) : ["no snapshots"]),
          ...(all.error ? [`the last try failed: ${all.error.message}`] : []),
        ].join("\n"),
      );
    });

  const withCopy = (command: Command) =>
    command
      .option(
        "--copy <url>",
        "keep a copy of the index folder in a bucket: an s3://bucket/prefix URL",
      )
      .option("--copy-endpoint <url>", "the copy's endpoint: an S3-compatible store such as R2")
      .option("--copy-region <region>", "the copy's region")
      .option(
        "--copy-credential <field=VARIABLE>",
        "a credential of the copy: field is accessKeyId, secretAccessKey or sessionToken; VARIABLE names an environment variable (repeatable; default the AWS variables)",
        collect,
      );

  const withBackup = (command: Command, what: string) =>
    command
      .option("--backup <url>", what)
      .option("--backup-endpoint <url>", "that place's endpoint (default the copy's)")
      .option("--backup-region <region>", "that place's region (default the copy's)")
      .option(
        "--backup-credential <field=VARIABLE>",
        "a credential of that place, as --copy-credential (repeatable; default the copy's)",
        collect,
      );

  withBackup(
    withCopy(
      sub("restore")
        .argument("<snapshot>", "the id of a snapshot, or latest")
        .description(
          "set a server's index back to a snapshot, or make an empty place in a bucket the copy of a new index from one",
        )
        .option("--bring-back", "also bring back what was removed since the snapshot"),
    ),
    "with no server: the place the snapshots are in",
  ).action(
    async (id: string, o: CopyFlags & BackupFlags & { bringBack?: boolean }, cmd: Command) => {
      const g = globals(cmd);
      if (g.server === undefined) {
        const copy = copyOptions(o);
        const backup = backupOptions(o, copy);
        if (!copy || !backup)
          throw invalid(
            "Without a server, restore needs the place of the snapshots and an empty place for the index.",
            "Add --backup <s3 url> and --copy <s3 url>, or --server <url>.",
          );
        if (!o.bringBack)
          throw invalid(
            "Without a server it is not known what was removed since the snapshot: all of it comes back.",
            "Add --bring-back if that is meant.",
          );
        const { restoreCopy } = await import("./folder-copy.ts");
        const settings = copyOf({ ...copy, backup });
        const made = await restoreCopy(id, settings, settings.backup!);
        return print(
          g,
          made,
          `restored: snapshot ${made.snapshot} is an index of its own in ${copy.uri}. Start a server on it with an empty folder and --saved-in-copy, or run gidx adopt.`,
        );
      }
      if (copyOptions(o) || hasBackupFlags(o))
        throw invalid(
          "The server knows its copy and its snapshots.",
          "Leave out --copy and --backup.",
        );
      const client = serverOf(g);
      const begun = await client.restoreSnapshot(id, { bringBack: o.bringBack === true });
      for (let idle = 0; ; await sleep(1_000)) {
        try {
          const { copy } = await client.status();
          if (copy?.restored?.id === begun.id) {
            const { restored } = copy;
            const lines = (what: string, { count, ids = [] }: SomeDocuments) =>
              count
                ? [
                    `${count} ${what}:`,
                    ...ids.map((one) => `  ${one.collection}  ${one.id}`),
                    ...(count > ids.length ? [`  and ${count - ids.length} more`] : []),
                  ]
                : [];
            return print(
              g,
              restored,
              [
                `restored: snapshot ${restored.snapshot}`,
                ...lines("documents saved since are not in it", restored.notInIt),
                ...lines("saves that waited in it were cancelled", restored.cancelled),
                ...(restored.removedAgain
                  ? [`${restored.removedAgain} documents removed since stay removed`]
                  : []),
              ].join("\n"),
            );
          }
          const { restoring, error } = await client.snapshots();
          // Between its end and the server's, a restore that was made looks as one that is not there.
          idle = restoring === begun.id ? 0 : idle + 1;
          if (error && idle)
            throw new GroveIndexError(
              "conflict",
              `The index was not restored, and nothing was changed: ${error.message}`,
            );
          if (idle > 2)
            throw new GroveIndexError(
              "conflict",
              "The server ended before the index was restored. Nothing was changed.",
              { hint: "Run the command again." },
            );
        } catch (error) {
          // The server is starting again, or another one is about to take the index over.
          if (
            !(error instanceof GroveIndexError) ||
            !["unavailable", "remote_failed", "store_locked"].includes(error.code)
          )
            throw error;
        }
      }
    },
  );

  withCopy(
    sub("adopt").description(
      "after a lost disk: make the empty folder --index names the writer of the index's copy in a bucket, and download it",
    ),
  ).action(async (o: CopyFlags, cmd: Command) => {
    const g = globals(cmd);
    const copy = copyOptions(o);
    if (!copy) throw invalid("adopt needs the copy to take over.", "Add --copy <s3 url>.");
    const { adoptCopy } = await import("./folder-copy.ts");
    const dir = indexFolderOf(g);
    const { record } = await adoptCopy(dir, serverStore(copy));
    print(
      g,
      { adopted: true, index: dir, tables: Object.keys(record.tables).length },
      `adopted: ${dir} now writes the index's copy. Start the server on it.`,
    );
  });

  const serve = sub("serve").description("serve an index over HTTP");
  serve
    .option(
      "--config <file>",
      "the server's JSON configuration: keys, and optional signingKeys, metricsKeys and fields",
    )
    .option("--config-json <json>", "the same JSON itself, to pass as a secret in the environment")
    .option(
      "--host [host]",
      "listen on this address (default 127.0.0.1), or all interfaces with bare --host",
    )
    .option(
      "--body-limit <bytes>",
      "maximum HTTP request size in bytes (default and maximum 256 MiB)",
    )
    .option(
      "--cache-limit <bytes>",
      "bytes LanceDB's caches may hold (default a quarter of the memory the process may use)",
    )
    .option(
      "--body-budget <bytes>",
      "most bytes of request bodies held at once (default an eighth of the memory the process may use)",
    )
    .option(
      "--disk-limit <bytes>",
      "most bytes the index folder may take on the server's disk (default as many as the disk has room for)",
    )
    .option("--stop-timeout <ms>", "how long a stop waits for requests in progress (default 20000)")
    .option("--restarts <n>", "how often this server was started again, for status to answer")
    .option(
      "--wanted-region <region>",
      "where this server should run; status says when it does not",
    )
    .option(
      "--next-embedder <name>",
      "the embedder that `gidx reindex` builds the index for, beside the one in use: siglip2, scripted, or a hosted <route>/<vendor>/<model>",
    )
    .option("--next-embedder-key-env <name>", "environment variable holding its key")
    .option("--next-embedder-profile <name>", "its AWS profile, when it is a bedrock one")
    .option("--next-embedder-dimension <n>", "its vector dimension")
    .option("--next-embedder-region <region>", "its region")
    .option("--port <n>", "the port (default 7700); 0 picks any free one")
    .option("--socket <path>", "listen on a local socket or Windows pipe")
    .option(
      "--blob-source <uri>",
      "read byte-less views by hash from this content-addressed source: <root>/sha256/<hex> (a folder, file://, https:// or s3://)",
    )
    .option(
      "--blob-endpoint <url>",
      "the s3:// source's endpoint: an S3-compatible store such as R2",
    )
    .option("--blob-region <name>", "the blob source's region")
    .option(
      "--allow-root <dir>",
      "a folder the MCP put tool may read files from over HTTP; repeatable",
      collect,
    )
    .option(
      "--blob-credential <field=VARIABLE>",
      "a credential field read from this environment variable; repeatable",
      (v: string, all: string[]) => [...all, v],
      [] as string[],
    );
  withBackup(
    withCopy(serve),
    "keep snapshots of the index in another place in a bucket: an s3://bucket/prefix URL; needs --copy",
  )
    .option(
      "--backup-every <time>",
      "take a snapshot this often, such as 24h (default only when asked)",
    )
    .option("--backup-keep <time>", "how long to keep each snapshot, such as 90d (default 30d)")
    .option(
      "--saved-in-copy",
      "for a disk that does not outlive the server: answer a save once the copy has it, show it in searches only then, and start by taking the copy over and making the folder what it holds",
    )
    .option(
      "--follow",
      "follow the copy and only read: download it into the empty folder --index names, and answer searches from it",
    )
    .option(
      "--take-over",
      "run two servers of one index, each with this flag: one writes, the other answers searches and takes over by itself when the first is lost. A save is answered once the copy has it",
    )
    .option(
      "--own-url <url>",
      "with --take-over: where the other server reaches this one, to pass on the requests that only the writer answers",
    )
    .option(
      "--peer <url>",
      "with --take-over: the --own-url of the other server. What only the writer answers is passed on there, with the caller's credential; repeatable",
      collect,
    )
    .action((_: ServeFlags, cmd: Command) => {
      readSettings(cmd);
      const g = globals(cmd);
      const o = cmd.opts<ServeFlags>();
      const next: unknown = o.nextEmbedder;
      if (typeof next === "string" && next !== "siglip2" && next !== "scripted")
        o.nextEmbedder = hosted(
          "--next-embedder",
          next,
          ["--next-embedder-key-env", o.nextEmbedderKeyEnv],
          ["--next-embedder-profile", o.nextEmbedderProfile],
          ["--next-embedder-dimension", o.nextEmbedderDimension],
          o.nextEmbedderRegion,
          g.allowRetention,
        );
      return serveCommand({ ...g, ...o }, io);
    });

  sub("mcp")
    .description("run the MCP server over stdio")
    .option(
      "--public",
      "also offer find_public and save_public, which search public libraries over the network and save a hit",
    )
    .option("--no-shared", "open the local index in this session alone")
    .action(async (o: { public?: boolean; shared: boolean }, cmd: Command) => {
      const closed = new Promise<void>((resolve) => process.stdin.once("close", resolve));
      const g = globals(cmd);
      const {
        serverKeyEnv: _,
        json: _json,
        ...options
      } = program.opts<Omit<SharedOptions, "backend"> & { serverKeyEnv: string; json?: boolean }>();
      if (program.getOptionValueSource("reranker") === "default") {
        delete options.reranker;
        delete g.reranker;
      }
      const session = await mcpSession(
        g,
        o.shared && g.server === undefined ? { ...options, backend: "shared" } : undefined,
      );
      g.state = session.state;
      try {
        const surface = o.public ? publicSurface(g, session.index) : undefined;
        await serveMcpStdio({
          folder: g.folder,
          readsFiles: true,
          index: session.index,
          remote: g.server !== undefined,
          ...folderOptions(g),
          ...(g.server === undefined && { setup: mcpSetup(g), localReason: session.localReason }),
          web: {
            ...(g.state !== undefined && { state: g.state }),
            ...(surfaceCapture(g) !== undefined && { capture: surfaceCapture(g) }),
          },
          ...(surface !== undefined && {
            public: surface.search,
            savePublic: surface.save,
          }),
        });
        await closed;
      } finally {
        await session.close();
      }
    });

  return program;
}

export async function main(
  argv: string[],
  io: Io = {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  },
): Promise<number> {
  const json = argv.includes("--json");
  try {
    await build(io).parseAsync(argv, { from: "user" });
    return 0;
  } catch (e) {
    if (e instanceof CommanderError && e.exitCode === 0) return 0;
    const err =
      e instanceof GroveIndexError
        ? e
        : e instanceof CommanderError
          ? e.code === "commander.help"
            ? invalid("Give a command.", "Add --help to list them.")
            : new GroveIndexError("invalid_input", e.message.replace(/^error: /, ""))
          : null;
    const code = err?.code ?? "internal";
    const message = err?.message ?? (e instanceof Error ? e.message : String(e));
    if (json) {
      io.stderr(
        `${JSON.stringify({ error: { code, message, hint: err?.hint, details: err?.details ?? {} } })}\n`,
      );
    } else {
      io.stderr(`error ${code}: ${message}\n${err?.hint ? `hint: ${err.hint}\n` : ""}`);
    }
    return 1;
  }
}

let stoppedServing = false;

/** Runs the command this process was started with, and sets what it exits with. */
export async function run(): Promise<void> {
  const code = await main(process.argv.slice(2));
  // A server that ended by itself has set its own.
  if (code) process.exitCode = code;
  // A model that was at work when the server stopped does not hold the process.
  if (stoppedServing) setTimeout(() => process.exit(), 500).unref();
}

if (import.meta.main) await run();
