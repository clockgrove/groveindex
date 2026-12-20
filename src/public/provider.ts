import { GroveIndexError } from "../errors.ts";
import { packageVersion } from "../version.ts";

export const LICENCES = [
  "cc0",
  "pdm",
  "by",
  "by-sa",
  "by-nc",
  "by-nd",
  "by-nc-sa",
  "by-nc-nd",
] as const;
export type KnownLicence = (typeof LICENCES)[number];
/** Licences that are a provider site's own terms, not a Creative Commons code. */
export const SITE_LICENCES = ["unsplash", "pexels", "pixabay"] as const;
export type SiteLicence = (typeof SITE_LICENCES)[number];
/** A licence code; "unknown" when the provider did not report one we recognise. Never a guess. */
export type PublicLicence = KnownLicence | SiteLicence | "unknown";

/** True for a known licence code, a site licence or "unknown". */
export const isLicence = (s: string): s is PublicLicence =>
  s === "unknown" ||
  (LICENCES as readonly string[]).includes(s) ||
  (SITE_LICENCES as readonly string[]).includes(s);

const BY_CODES = ["by", "by-sa", "by-nc", "by-nd", "by-nc-sa", "by-nc-nd"] as const;
const VERSION = /^\d+(\.\d+)?$/;

/** Normalises a provider's licence text ("CC BY-SA 4.0", "cc-by-sa-4.0", "by-sa", "CC0", "cc0-1.0", "pd", "pdm", "Public domain") to { licence, version? }; anything unrecognised is { licence: "unknown" }. */
export function normaliseLicence(text: string | undefined | null): {
  licence: KnownLicence | "unknown";
  version?: string;
} {
  const unknown = { licence: "unknown" as const };
  if (!text) return unknown;
  let t = text.trim().toLowerCase();
  if (t.startsWith("cc-") || t.startsWith("cc ")) t = t.slice(3);
  t = t.replace(/\s+/g, "-");
  if (t === "cc0" || t === "cc-zero") return { licence: "cc0" };
  if (t === "cc0-1.0") return { licence: "cc0", version: "1.0" };
  if (t === "pd" || t === "pdm" || t === "public-domain") return { licence: "pdm" };
  if (t === "pdm-1.0") return { licence: "pdm", version: "1.0" };
  for (const code of BY_CODES) {
    if (t === code) return { licence: code };
    if (!t.startsWith(`${code}-`)) continue;
    const parts = t.slice(code.length + 1).split("-");
    const [ver, jurisdiction, ...rest] = parts;
    if (ver === undefined || !VERSION.test(ver) || rest.length > 0) continue;
    if (jurisdiction !== undefined && !/^[a-z]{2}$/.test(jurisdiction)) continue;
    return { licence: code, version: ver };
  }
  return unknown;
}

/** How a provider lets its results be kept and linked. */
export interface PublicRules {
  /** "query": thumbnails, vectors and replies live for one query only; { seconds }: the provider's API replies are kept in memory that long, as its terms require. */
  cache: "query" | { seconds: number };
  /** Whether a hit may be copied into a collection. */
  save: boolean;
  /** Whether a caller may embed the provider's image URLs directly in its own pages. */
  hotlink: boolean;
  /** The provider's rule in words. */
  note: string;
}

/** One result as a provider returns it, before local ranking. */
export interface PublicCandidate {
  /** The provider's own id of the image. */
  id: string;
  title: string;
  /** The image file's URL, when reported. */
  url?: string;
  /** A small preview to embed; absent when the provider gives none. */
  thumbnail?: string;
  /** The page describing the image at its source. */
  landing: string;
  licence: PublicLicence;
  licenceVersion?: string;
  licenceUrl?: string;
  creator?: string;
  /** Text crediting the work as its licence asks, built only from what the provider reported. */
  attribution: string;
  /** The provider's description text. */
  description?: string;
  /** The link back to the provider that its rules require be shown with the hit. */
  backlink?: string;
  /** An endpoint the provider asks to be called when the hit is saved or downloaded. */
  downloadLocation?: string;
}

/** "download" fetches the full image when saving; "track" is a call the provider asks for when a hit is saved. */
export type PublicCallPurpose = "token" | "search" | "thumbnail" | "download" | "track";

/** One HTTP request made to a provider. `status` is null when no response came; `error` then says why. */
export interface PublicCall {
  provider: string;
  purpose: PublicCallPurpose;
  method: string;
  url: string;
  status: number | null;
  error?: string;
}

/** What searchPublic gives a provider: a fetch that records each call in the result. */
export interface PublicContext {
  fetch(purpose: PublicCallPurpose, url: string, init?: RequestInit): Promise<Response>;
}

export interface PublicSearchRequest {
  words: string;
  /** The most candidates wanted. */
  limit: number;
  /** When given, only these licences are wanted (a provider may filter server-side; searchPublic filters again). */
  licences?: PublicLicence[];
}

/** A public image library, queried live. Each provider is one file; any key it uses comes only from the environment. */
export interface PublicProvider {
  readonly id: string;
  /** True when each call costs money. A provider with `paid` or a `credential` is called only when the caller names it. */
  readonly paid: boolean;
  /** The environment variable holding its key and whether it is set; a provider with a credential is keyed. */
  readonly credential?: { variable: string; present: boolean };
  readonly rules: PublicRules;
  /** The requests its search would make now (default 1); 0 when a cached reply would answer. */
  plan?(request: PublicSearchRequest): number;
  /** What the provider's rules ask when a hit is saved, before the image is downloaded. */
  save?(hit: PublicCandidate, ctx: PublicContext): Promise<void>;
  /** Candidates in the provider's own order, best first. */
  search(request: PublicSearchRequest, ctx: PublicContext): Promise<PublicCandidate[]>;
  /** The thumbnail's encoded bytes. */
  thumbnail(candidate: PublicCandidate, ctx: PublicContext): Promise<Uint8Array>;
}

export type PublicSignalName = "provider" | "words-image" | "example";
export interface PublicSignal {
  signal: PublicSignalName;
  rank: number;
  score: number;
}

/** A ranked public hit: always carries its provider, landing page, licence and attribution. */
export interface PublicHit extends PublicCandidate {
  provider: string;
  rank: number;
  score: number;
  signals: PublicSignal[];
}

/** The User-Agent every provider request sends: names GroveIndex, its version and where to reach it. */
export const PUBLIC_USER_AGENT = `GroveIndex/${packageVersion} (https://github.com/clockgrove/groveindex; public image search)`;

/** Fetches with a 15 s timeout through ctx and throws GroveIndexError("remote_failed") on a non-2xx status. */
/** Query parameters that carry an API key, removed from every URL GroveIndex records or reports. */
const SECRET_PARAMS = ["key", "api_key", "client_id", "access_key"];

/** `url` without the query parameters that carry an API key. */
export function redactUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  let changed = false;
  for (const name of SECRET_PARAMS) {
    if (u.searchParams.has(name)) {
      u.searchParams.delete(name);
      changed = true;
    }
  }
  return changed ? u.toString() : url;
}

export async function providerFetch(
  ctx: PublicContext,
  purpose: PublicCallPurpose,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await ctx.fetch(purpose, url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new GroveIndexError(
      "remote_failed",
      `${purpose} request failed with HTTP ${response.status}`,
      { details: { url: redactUrl(url), status: response.status } },
    );
  }
  return response;
}

/** The error for a named provider whose API key is not set. */
export function credentialMissing(provider: string, variable: string): GroveIndexError {
  return new GroveIndexError("credential_missing", `${provider} needs an API key`, {
    hint: `Set ${variable} in the environment to the ${provider} API key.`,
    details: { provider, variable },
  });
}

/** Throws credentialMissing when the provider is keyed and its key is absent. */
export function requireCredential(p: PublicProvider): void {
  if (p.credential && !p.credential.present) throw credentialMissing(p.id, p.credential.variable);
}
