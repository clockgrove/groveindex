import { mkdir, writeFile } from "node:fs/promises";
import { join, posix, resolve } from "node:path";
import { GroveIndexError } from "../errors.ts";
import {
  PUBLIC_USER_AGENT,
  type PublicCall,
  type PublicCandidate,
  type PublicContext,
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

const safeName = (id: string): string => {
  const s = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  return s === "" || s === "." || s === ".." ? "_" : s;
};

function extensionOf(contentType: string | null, url: string): string {
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const known = EXTENSIONS[type];
  if (known !== undefined) return known;
  try {
    const m = /\.([A-Za-z0-9]{1,5})$/.exec(new URL(url).pathname);
    if (m?.[1] !== undefined) return m[1].toLowerCase();
  } catch {
    // not a URL: fall through
  }
  return "img";
}

/** Copies a public hit into `<folder>/public/<provider>/` with a hidden sidecar of its provenance, after the provider's own save step. */
export async function savePublic(
  hit: PublicCandidate & { provider: string },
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
  const url = hit.url ?? hit.thumbnail;
  if (url === undefined) {
    throw new GroveIndexError("invalid_input", `The hit "${hit.id}" has no image URL to save.`, {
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

  const name = `${safeName(hit.id)}.${extensionOf(response.headers.get("content-type"), url)}`;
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
  };
  await writeFile(path, bytes);
  await writeFile(join(dir, `.${name}.public.json`), `${JSON.stringify(fields, null, 2)}\n`);
  return { id: posix.join("public", safeName(provider.id), name), path, fields, calls };
}
