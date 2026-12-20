import { readFileSync } from "node:fs";
import { GroveIndexError } from "../errors.ts";

const version = (
  JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
    version: string;
  }
).version;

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
/** A licence code; "unknown" when the provider did not report one we recognise. Never a guess. */
export type PublicLicence = KnownLicence | "unknown";

/** True for a known licence code or "unknown". */
export const isLicence = (s: string): s is PublicLicence =>
  s === "unknown" || (LICENCES as readonly string[]).includes(s);

const BY_CODES = ["by", "by-sa", "by-nc", "by-nd", "by-nc-sa", "by-nc-nd"] as const;
const VERSION = /^\d+(\.\d+)?$/;

/** Normalises a provider's licence text ("CC BY-SA 4.0", "cc-by-sa-4.0", "by-sa", "CC0", "cc0-1.0", "pd", "pdm", "Public domain") to { licence, version? }; anything unrecognised is { licence: "unknown" }. */
export function normaliseLicence(text: string | undefined | null): {
  licence: PublicLicence;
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
  /** "query": thumbnails and vectors live for one query only; nothing is stored. */
  cache: "query";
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
}

export type PublicCallPurpose = "token" | "search" | "thumbnail";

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
  /** True when each call costs money; such a provider is called only when named. */
  readonly paid: boolean;
  readonly rules: PublicRules;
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
export const PUBLIC_USER_AGENT = `GroveIndex/${version} (https://github.com/clockgrove/groveindex; public image search)`;

/** Fetches with a 15 s timeout through ctx and throws GroveIndexError("remote_failed") on a non-2xx status. */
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
      { details: { url, status: response.status } },
    );
  }
  return response;
}
