import { GroveIndexError } from "../errors.ts";
import {
  type KnownLicence,
  normaliseLicence,
  PREVIEW_MAX_BYTES,
  PUBLIC_USER_AGENT,
  type PublicCandidate,
  type PublicContext,
  type PublicProvider,
  type PublicSearchRequest,
  providerFetch,
  readCapped,
} from "./provider.ts";

export interface OpenverseOptions {
  /** default process.env */
  env?: NodeJS.ProcessEnv;
  /** default env.GROVEINDEX_OPENVERSE_URL ?? "https://api.openverse.org" */
  baseUrl?: string;
}

interface OpenverseItem {
  id?: string;
  title?: string | null;
  url?: string | null;
  thumbnail?: string | null;
  foreign_landing_url?: string | null;
  creator?: string | null;
  license?: string | null;
  license_version?: string | null;
  license_url?: string | null;
  attribution?: string | null;
  duration?: number | null;
}

const LICENCE_NAMES: Record<KnownLicence, string> = {
  cc0: "CC0",
  pdm: "Public Domain Mark",
  by: "CC BY",
  "by-sa": "CC BY-SA",
  "by-nc": "CC BY-NC",
  "by-nd": "CC BY-ND",
  "by-nc-sa": "CC BY-NC-SA",
  "by-nc-nd": "CC BY-NC-ND",
};

const text = (v: string | null | undefined): string | undefined => (v ? v : undefined);

function toCandidate(item: OpenverseItem, media: "image" | "audio"): PublicCandidate | undefined {
  if (!item.id) return undefined;
  const normalised = normaliseLicence(item.license);
  const licenceVersion =
    normalised.licence === "unknown"
      ? undefined
      : (text(item.license_version) ?? normalised.version);
  const licenceUrl = text(item.license_url);
  const creator = text(item.creator);
  const title = item.title ?? "";

  let attribution = text(item.attribution);
  if (!attribution) {
    attribution = title ? `"${title}"` : "";
    if (creator) attribution += attribution ? ` by ${creator}` : `By ${creator}`;
    if (normalised.licence !== "unknown") {
      const name = LICENCE_NAMES[normalised.licence];
      const licenceText = licenceVersion ? `${name} ${licenceVersion}` : name;
      attribution += `${attribution ? " is" : "Work is"} licensed under ${licenceText}`;
    }
    if (licenceUrl) attribution += attribution ? ` (${licenceUrl})` : licenceUrl;
  }

  const candidate: PublicCandidate = {
    id: item.id,
    title,
    landing: text(item.foreign_landing_url) ?? `https://openverse.org/${media}/${item.id}`,
    licence: normalised.licence,
    attribution,
    credit: "made using Openverse",
    backlink: "https://openverse.org",
  };
  const url = text(item.url);
  if (url) candidate.url = url;
  if (media === "audio") {
    if (url) candidate.preview = url;
    if (typeof item.duration === "number" && Number.isFinite(item.duration)) {
      candidate.duration = item.duration / 1000;
    }
  }
  const thumbnail = text(item.thumbnail);
  if (thumbnail) candidate.thumbnail = thumbnail;
  if (licenceVersion) candidate.licenceVersion = licenceVersion;
  if (licenceUrl) candidate.licenceUrl = licenceUrl;
  if (creator) candidate.creator = creator;
  return candidate;
}

/** Openverse, anonymous by default; OPENVERSE_CLIENT_ID and OPENVERSE_CLIENT_SECRET raise its limits. */
export function openverseProvider(o: OpenverseOptions = {}): PublicProvider {
  const env = o.env ?? process.env;
  let base = o.baseUrl ?? env.GROVEINDEX_OPENVERSE_URL ?? "https://api.openverse.org";
  while (base.endsWith("/")) base = base.slice(0, -1);
  const clientId = env.OPENVERSE_CLIENT_ID;
  const clientSecret = env.OPENVERSE_CLIENT_SECRET;
  const authenticated = Boolean(clientId && clientSecret);
  let token: { value: string; expiresAt: number } | undefined;

  async function authorization(ctx: PublicContext): Promise<Record<string, string>> {
    if (!authenticated) return {};
    if (!token || Date.now() >= token.expiresAt) {
      const res = await providerFetch(ctx, "token", `${base}/v1/auth_tokens/token/`, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "User-Agent": PUBLIC_USER_AGENT,
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "client_credentials",
          client_id: clientId as string,
          client_secret: clientSecret as string,
        }).toString(),
      });
      const body = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!body.access_token) {
        throw new GroveIndexError("remote_failed", "token response had no access_token");
      }
      token = {
        value: body.access_token,
        expiresAt: Date.now() + (body.expires_in ?? 0) * 1000,
      };
    }
    return { Authorization: `Bearer ${token.value}` };
  }

  return {
    id: "openverse",
    paid: false,
    media: ["image", "audio"],
    rules: {
      cache: "query",
      save: true,
      hotlink: false,
      note: 'Openverse thumbnails and audio previews are served through its API: fetched for one query and never kept. Link the landing page, credit the work, and show "made using Openverse" with every result; do not hotlink.',
    },
    async search(request: PublicSearchRequest, ctx) {
      const auth = await authorization(ctx);
      const params = new URLSearchParams({
        q: request.words,
        page_size: String(Math.min(request.limit, authenticated ? 500 : 20)),
      });
      // A server-side filter drops results whose licence is missing or unrecognised, which
      // normalise to "unknown": filter there only when "unknown" is not asked for.
      const wanted = request.licences ?? [];
      if (wanted.length > 0 && !wanted.includes("unknown")) {
        params.set("license", wanted.join(","));
      }
      const media = request.media === "audio" ? "audio" : "image";
      const res = await providerFetch(
        ctx,
        "search",
        `${base}/v1/${media === "audio" ? "audio" : "images"}/?${params}`,
        {
          headers: { "User-Agent": PUBLIC_USER_AGENT, Accept: "application/json", ...auth },
        },
      );
      const body = (await res.json()) as { results?: OpenverseItem[] };
      const out: PublicCandidate[] = [];
      for (const item of body.results ?? []) {
        const c = toCandidate(item, media);
        if (c) out.push(c);
      }
      return out;
    },
    async thumbnail(candidate, ctx) {
      if (!candidate.thumbnail) {
        throw new GroveIndexError("invalid_input", `candidate ${candidate.id} has no thumbnail`);
      }
      const auth = await authorization(ctx);
      const res = await providerFetch(ctx, "thumbnail", candidate.thumbnail, {
        headers: { "User-Agent": PUBLIC_USER_AGENT, ...auth },
      });
      return new Uint8Array(await res.arrayBuffer());
    },
    async preview(candidate, ctx) {
      if (!candidate.preview) {
        throw new GroveIndexError("invalid_input", `candidate ${candidate.id} has no preview`);
      }
      const auth = candidate.preview.startsWith(`${base}/`) ? await authorization(ctx) : {};
      const res = await providerFetch(ctx, "preview", candidate.preview, {
        headers: { "User-Agent": PUBLIC_USER_AGENT, Accept: "audio/*", ...auth },
      });
      // the preview is the start of the file: a long recording is never downloaded whole
      return readCapped(res, PREVIEW_MAX_BYTES);
    },
  };
}
