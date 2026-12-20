/** A read-only, content-addressed blob source: `<root>/sha256/<64 hex>` holds the raw bytes. */
import { createHash, createHmac, createSign } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { GroveIndexError } from "./errors.ts";
import type { CredentialsEnv } from "./open-store.ts";

export interface BlobSourceSettings {
  /** file:///root or a plain path, s3://bucket[/prefix], az://container[/prefix], gs://bucket[/prefix] */
  uri: string;
  options?: { endpoint?: string; region?: string };
  credentialsEnv?: CredentialsEnv;
  /** The environment credentials are read from; process.env when absent. */
  env?: Record<string, string | undefined>;
}

export type BlobRead =
  | { found: true; bytes: Uint8Array }
  | { found: false; reason: "missing" | "refused" };

export interface BlobSource {
  /** The source's URI, without credentials. */
  readonly uri: string;
  /** Reads `<root>/sha256/<hex>`; the only call a source makes, a single read (HTTP GET / file read). */
  read(sha256: string): Promise<BlobRead>;
}

export const blobKey = (sha256: string): string => `sha256/${sha256}`;

type Env = Record<string, string | undefined>;
type Fetch = typeof fetch;

const HEX = /^[0-9a-f]{64}$/;
const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
const AZURE_VERSION = "2021-08-06";
const GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_only";
const GCS_TOKEN_URI = "https://oauth2.googleapis.com/token";

const sha256 = (data: string): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac("sha256", key).update(data).digest();

const invalid = (message: string, details: Record<string, unknown>): GroveIndexError =>
  new GroveIndexError("store_settings_invalid", message, {
    details,
    hint: "Set the variables credentialsEnv names.",
  });

const encodeSegment = (s: string): string =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const encodePath = (path: string): string => path.split("/").map(encodeSegment).join("/");

export interface S3GetSigning {
  method: string;
  url: URL;
  /** Headers besides host, x-amz-date and x-amz-content-sha256 (added when absent) that are signed. */
  headers?: Record<string, string>;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  now: Date;
}

/** The SigV4 Authorization header for a request with an empty body. */
export function signS3Get(s: S3GetSigning): string {
  const amzDate = s.now.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(s.headers ?? {})) headers[k.toLowerCase()] = v.trim();
  headers.host = s.url.host;
  headers["x-amz-date"] ??= amzDate;
  headers["x-amz-content-sha256"] ??= EMPTY_SHA256;
  const names = Object.keys(headers).sort();
  const signedHeaders = names.join(";");
  const query = [...s.url.searchParams.entries()]
    .map(([k, v]) => `${encodeSegment(k)}=${encodeSegment(v)}`)
    .sort()
    .join("&");
  const canonical = [
    s.method,
    s.url.pathname,
    query,
    ...names.map((n) => `${n}:${headers[n]}`),
    "",
    signedHeaders,
    headers["x-amz-content-sha256"],
  ].join("\n");
  const scope = `${day}/${s.region}/s3/aws4_request`;
  const toSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${sha256(canonical)}`;
  const kDate = hmac(`AWS4${s.secretAccessKey}`, day);
  const kSigning = hmac(hmac(hmac(kDate, s.region), "s3"), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(toSign).digest("hex");
  return `AWS4-HMAC-SHA256 Credential=${s.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

export interface AzureGetSigning {
  url: URL;
  account: string;
  /** Base64 account key. */
  accountKey: string;
  date: string;
  version: string;
}

/** The Shared Key Authorization header for a GET with no body and no standard headers. */
export function signAzureGet(s: AzureGetSigning): string {
  const toSign = `GET${"\n".repeat(12)}x-ms-date:${s.date}\nx-ms-version:${s.version}\n/${s.account}${s.url.pathname}`;
  const signature = createHmac("sha256", Buffer.from(s.accountKey, "base64"))
    .update(toSign)
    .digest("base64");
  return `SharedKey ${s.account}:${signature}`;
}

function credentials(
  settings: BlobSourceSettings,
  scheme: string,
  fields: { field: keyof CredentialsEnv; optional?: true }[],
): Record<string, string> {
  const env: Env = settings.env ?? process.env;
  const names = settings.credentialsEnv ?? {};
  const out: Record<string, string> = {};
  for (const { field, optional } of fields) {
    const name = names[field];
    if (name === undefined) {
      if (optional) continue;
      throw invalid(
        `credentialsEnv names no ${field} variable; a ${scheme}:// source is never opened without explicit credentials.`,
        { field },
      );
    }
    const value = env[name];
    if (value === undefined || value === "") {
      throw invalid(`The source credential variable ${name} is not set in the environment.`, {
        variable: name,
      });
    }
    out[field] = value;
  }
  return out;
}

const failed = (message: string, details: Record<string, unknown>, cause?: unknown) =>
  new GroveIndexError("remote_failed", message, { details, cause });

function statusRead(status: number, uri: string): BlobRead | undefined {
  if (status === 404) return { found: false, reason: "missing" };
  if (status === 401 || status === 403) return { found: false, reason: "refused" };
  if (status === 200) return undefined;
  throw failed(`The blob source answered ${status}.`, { uri, status });
}

async function getBytes(
  doFetch: Fetch,
  url: string,
  headers: Record<string, string>,
  uri: string,
): Promise<BlobRead> {
  let res: Response;
  try {
    res = await doFetch(url, { method: "GET", headers });
  } catch (cause) {
    throw failed("The blob source could not be reached.", { uri }, cause);
  }
  const early = statusRead(res.status, uri);
  if (early) return early;
  return { found: true, bytes: new Uint8Array(await res.arrayBuffer()) };
}

function splitUri(uri: string, scheme: string): { bucket: string; prefix: string } {
  const rest = uri.slice(scheme.length + 3);
  const slash = rest.indexOf("/");
  const bucket = slash < 0 ? rest : rest.slice(0, slash);
  if (bucket === "")
    throw invalid(`The ${scheme}:// source names no bucket or container.`, { scheme });
  const prefix = slash < 0 ? "" : rest.slice(slash + 1).replace(/^\/+|\/+$/g, "");
  return { bucket, prefix };
}

const keyOf = (prefix: string, hex: string): string =>
  prefix === "" ? blobKey(hex) : `${prefix}/${blobKey(hex)}`;

function checkHash(hex: string): void {
  if (!HEX.test(hex)) {
    throw new GroveIndexError("invalid_input", "A blob hash is 64 lowercase hex characters.", {
      hint: "Pass the sha256 of the bytes as lowercase hex.",
    });
  }
}

function folderSource(root: string, uri: string): BlobSource {
  return {
    uri,
    async read(hex) {
      checkHash(hex);
      try {
        return { found: true, bytes: new Uint8Array(await readFile(join(root, "sha256", hex))) };
      } catch (cause) {
        const code = (cause as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") return { found: false, reason: "missing" };
        if (code === "EACCES" || code === "EPERM") return { found: false, reason: "refused" };
        throw failed("The blob folder could not be read.", { uri, code }, cause);
      }
    },
  };
}

function s3Source(settings: BlobSourceSettings, doFetch: Fetch, now: () => Date): BlobSource {
  const { bucket, prefix } = splitUri(settings.uri, "s3");
  const creds = credentials(settings, "s3", [
    { field: "accessKeyId" },
    { field: "secretAccessKey" },
    { field: "sessionToken", optional: true },
  ]);
  const region = settings.options?.region ?? "us-east-1";
  const endpoint = settings.options?.endpoint?.replace(/\/+$/, "");
  return {
    uri: settings.uri,
    async read(hex) {
      checkHash(hex);
      const key = encodePath(keyOf(prefix, hex));
      const url = new URL(
        endpoint !== undefined
          ? `${endpoint}/${encodeSegment(bucket)}/${key}`
          : `https://${bucket}.s3.${region}.amazonaws.com/${key}`,
      );
      const when = now();
      const headers: Record<string, string> = {
        "x-amz-date": when.toISOString().replace(/[-:]|\.\d{3}/g, ""),
        "x-amz-content-sha256": EMPTY_SHA256,
      };
      if (creds.sessionToken !== undefined) headers["x-amz-security-token"] = creds.sessionToken;
      const authorization = signS3Get({
        method: "GET",
        url,
        headers,
        region,
        accessKeyId: creds.accessKeyId as string,
        secretAccessKey: creds.secretAccessKey as string,
        now: when,
      });
      return getBytes(doFetch, url.href, { ...headers, authorization }, settings.uri);
    },
  };
}

function azureSource(settings: BlobSourceSettings, doFetch: Fetch, now: () => Date): BlobSource {
  const { bucket: container, prefix } = splitUri(settings.uri, "az");
  const creds = credentials(settings, "az", [{ field: "accountName" }, { field: "accountKey" }]);
  const account = creds.accountName as string;
  const endpoint = settings.options?.endpoint?.replace(/\/+$/, "");
  return {
    uri: settings.uri,
    async read(hex) {
      checkHash(hex);
      const key = encodePath(keyOf(prefix, hex));
      const url = new URL(
        `${endpoint ?? `https://${account}.blob.core.windows.net`}/${encodeSegment(container)}/${key}`,
      );
      const date = now().toUTCString();
      const authorization = signAzureGet({
        url,
        account,
        accountKey: creds.accountKey as string,
        date,
        version: AZURE_VERSION,
      });
      return getBytes(
        doFetch,
        url.href,
        { "x-ms-date": date, "x-ms-version": AZURE_VERSION, authorization },
        settings.uri,
      );
    },
  };
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString("base64url");

function gcsSource(settings: BlobSourceSettings, doFetch: Fetch, now: () => Date): BlobSource {
  const { bucket, prefix } = splitUri(settings.uri, "gs");
  const creds = credentials(settings, "gs", [{ field: "serviceAccountKey" }]);
  let account: { client_email: string; private_key: string; token_uri?: string };
  try {
    account = JSON.parse(creds.serviceAccountKey as string);
    if (typeof account.client_email !== "string" || typeof account.private_key !== "string") {
      throw new Error("incomplete");
    }
  } catch {
    throw invalid("The serviceAccountKey variable does not hold a service-account key JSON.", {
      field: "serviceAccountKey",
    });
  }
  const endpoint = (settings.options?.endpoint ?? "https://storage.googleapis.com").replace(
    /\/+$/,
    "",
  );
  const tokenUri = account.token_uri ?? GCS_TOKEN_URI;
  let token: { value: string; expires: number } | undefined;

  async function accessToken(): Promise<string> {
    const nowMs = now().getTime();
    if (token !== undefined && token.expires - 60_000 > nowMs) return token.value;
    const iat = Math.floor(nowMs / 1000);
    const unsigned = `${b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64url(
      JSON.stringify({
        iss: account.client_email,
        scope: GCS_SCOPE,
        aud: tokenUri,
        iat,
        exp: iat + 3600,
      }),
    )}`;
    let assertion: string;
    try {
      assertion = `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(account.private_key).toString("base64url")}`;
    } catch {
      throw invalid("The service-account private key could not sign a token request.", {
        field: "serviceAccountKey",
      });
    }
    let res: Response;
    try {
      res = await doFetch(tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion,
        }).toString(),
      });
    } catch (cause) {
      throw failed("The token endpoint could not be reached.", { uri: settings.uri }, cause);
    }
    if (res.status !== 200) {
      throw failed(`The token endpoint answered ${res.status}.`, {
        uri: settings.uri,
        status: res.status,
      });
    }
    const body = (await res.json()) as { access_token?: string; expires_in?: number };
    if (typeof body.access_token !== "string") {
      throw failed("The token endpoint returned no access token.", { uri: settings.uri });
    }
    token = { value: body.access_token, expires: nowMs + (body.expires_in ?? 3600) * 1000 };
    return token.value;
  }

  return {
    uri: settings.uri,
    async read(hex) {
      checkHash(hex);
      const bearer = await accessToken();
      const url = `${endpoint}/${encodeSegment(bucket)}/${encodePath(keyOf(prefix, hex))}`;
      return getBytes(doFetch, url, { authorization: `Bearer ${bearer}` }, settings.uri);
    },
  };
}

export function openBlobSource(
  settings: BlobSourceSettings,
  o: { fetch?: typeof fetch; now?: () => Date } = {},
): BlobSource {
  const doFetch = o.fetch ?? fetch;
  const now = o.now ?? (() => new Date());
  const m = /^([a-z][a-z0-9+.-]*):\/\//i.exec(settings.uri);
  const scheme = m?.[1]?.toLowerCase();
  if (scheme === undefined) return folderSource(settings.uri, settings.uri);
  if (scheme === "file") return folderSource(fileURLToPath(settings.uri), settings.uri);
  if (scheme === "s3") return s3Source(settings, doFetch, now);
  if (scheme === "az") return azureSource(settings, doFetch, now);
  if (scheme === "gs") return gcsSource(settings, doFetch, now);
  throw invalid(`A ${scheme}:// blob source is not one that can be opened.`, { scheme });
}
