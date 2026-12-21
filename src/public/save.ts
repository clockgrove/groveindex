import { mkdir, writeFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { AUDIO_EXTENSIONS } from "../audio.ts";
import { VIDEO_EXTENSIONS } from "../video.ts";
import { GroveIndexError } from "../errors.ts";
import {
  PUBLIC_USER_AGENT,
  type PublicCall,
  type PublicCandidate,
  type PublicContext,
  type PublicMedia,
  type PublicProvider,
  providerFetch,
  requireCredential,
} from "./provider.ts";

export interface SavedPublic {
  /** The saved file's id in the folder: its path relative to the folder, with `/`. */
  id: string;
  /** The saved file's absolute path. */
  path: string;
  /** What the sidecar records, which the folder source adds to the document's fields. */
  fields: Record<string, string>;
  /** Every request made to save it, in order. */
  calls: PublicCall[];
}

export interface SavePublicOptions {
  folder: string;
  providers: PublicProvider[];
  /** default globalThis.fetch */
  fetch?: typeof fetch;
}

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
};

const AUDIO_TYPES: Record<string, string> = {
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

export const safeName = (id: string): string => {
  const s = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return s === "" || s === "." || s === ".." ? "_" : s;
};

// Legacy saves have no marker. Keep their exact field order and encoding recognizable.
export function serializeProvenance(fields: Record<string, unknown>): string {
  const keys = [
    "provider",
    "licence",
    "licenceVersion",
    "licenceUrl",
    "attribution",
    "landing",
    "creator",
    "media",
    "mediaUrl",
    "gidxPoster",
  ];
  return `${JSON.stringify(fields, keys, 2)}\n`;
}

function extensionOf(contentType: string | null, url: string, audio: boolean): string {
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const known = audio ? AUDIO_TYPES[type] : EXTENSIONS[type];
  if (known !== undefined) return known;
  try {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(new URL(url).pathname);
    const ext = m?.[1]?.toLowerCase();
    if (ext !== undefined && (!audio || AUDIO_EXTENSIONS.has(ext) || VIDEO_EXTENSIONS.has(ext)))
      return ext;
  } catch {
    // not a URL: fall through
  }
  return audio ? "audio" : "img";
}

/**
 * Copies a public hit into `<folder>/public/<provider>/` with a hidden sidecar of its provenance
 * (provider, licence, licence version and URL, attribution, landing page, creator), after the
 * provider's own save step. An image saves its file, an audio hit its clip, and a video hit its
 * poster image, which the folder source indexes as a still: its sidecar carries `media: video`
 * and the video's own URL as `mediaUrl`, beside the licence and attribution. The poster is what
 * ranks the video in the image space, as it does in search.
 */
export async function savePublic(
  hit: PublicCandidate & { provider: string; media?: PublicMedia },
  o: SavePublicOptions,
): Promise<SavedPublic> {
  const provider = o.providers.find((p) => p.id === hit.provider);
  if (!provider) {
    throw new GroveIndexError("invalid_input", `Unknown provider "${hit.provider}".`, {
      hint: `Known providers: ${o.providers.map((p) => p.id).join(", ")}.`,
    });
  }
  if (!provider.rules.save) {
    throw new GroveIndexError("invalid_input", `${provider.id} results cannot be saved.`, {
      hint: `${provider.id}'s rules keep nothing beyond the query: ${provider.rules.note}`,
      details: { provider: provider.id },
    });
  }
  requireCredential(provider);
  const media = hit.media ?? "image";
  const url =
    media === "audio"
      ? (hit.url ?? hit.preview)
      : media === "video"
        ? hit.thumbnail
        : (hit.url ?? hit.thumbnail);
  if (url === undefined) {
    const what =
      media === "video"
        ? "has no poster to save"
        : media === "audio"
          ? "has no media URL to save"
          : "has no image URL to save";
    throw new GroveIndexError("invalid_input", `The hit "${hit.id}" ${what}.`, {
      details: { provider: provider.id, id: hit.id },
    });
  }

  const calls: PublicCall[] = [];
  const doFetch = o.fetch ?? globalThis.fetch;
  const ctx: PublicContext = {
    async fetch(purpose, target, init) {
      const call: PublicCall = {
        provider: provider.id,
        purpose,
        method: init?.method ?? "GET",
        url: target,
        status: null,
      };
      calls.push(call);
      try {
        const response = await doFetch(target, init);
        call.status = response.status;
        return response;
      } catch (e) {
        call.error = e instanceof Error ? e.message : String(e);
        throw e;
      }
    },
  };

  await provider.save?.(hit, ctx);
  const response = await providerFetch(ctx, "download", url, {
    headers: { "User-Agent": PUBLIC_USER_AGENT },
  });
  const bytes = new Uint8Array(await response.arrayBuffer());

  const name = `${safeName(hit.id)}.${extensionOf(response.headers.get("content-type"), url, media === "audio")}`;
  const dir = join(resolve(o.folder), "public", safeName(provider.id));
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  const fields: Record<string, string> = {
    provider: provider.id,
    licence: hit.licence,
    ...(hit.licenceVersion !== undefined && { licenceVersion: hit.licenceVersion }),
    ...(hit.licenceUrl !== undefined && { licenceUrl: hit.licenceUrl }),
    attribution: hit.attribution,
    landing: hit.landing,
    ...(hit.creator !== undefined && { creator: hit.creator }),
    // a video is saved as its poster: the document says it is a video and where the video is
    ...(media === "video" && { media: "video" }),
    ...(hit.url !== undefined && { mediaUrl: hit.url }),
  };
  await writeFile(path, bytes);
  const provenance = media === "video" ? { ...fields, gidxPoster: name } : fields;
  await writeFile(join(dir, `.${name}.public.json`), serializeProvenance(provenance));
  return { id: posix.join("public", safeName(provider.id), name), path, fields, calls };
}
