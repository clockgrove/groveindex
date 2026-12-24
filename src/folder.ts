/**
 * A plain folder as a source: each file is a document whose id is its path relative to the folder.
 * An image file (png, jpg, jpeg, webp, gif) is one image view, followed by the text views
 * GroveConvert's LiteParse reads from it by OCR in English, on this machine. A failed OCR leaves just
 * the image view. Every other file that is not audio or
 * video is converted to a canonical document through GroveConvert, or read as text or JSON by
 * GroveIndex itself, and has media `text`; its views carry the page, section, slide, sheet range or
 * moment they came from. The source file is not kept, only its conversion and where it came from
 * (see conversion.ts); a file that cannot be converted has no views and its version says why. An audio file (by extension) has media `audio` and is cut into
 * 10-second mono 48 kHz windows, one `audio` view each with its start and end. GroveConvert reads a
 * WAV itself and any other format through FFmpeg, and without FFmpeg it yields no
 * views and is indexed by its text and fields alone. Such a file's version says so, so it is loaded
 * again once FFmpeg is found.
 * A video file (by extension) has media `video`. FFmpeg keeps its scene-change frames, with a
 * fixed-rate floor, as `image` views `f0`, `f1`, ... each running to the next kept frame, and its
 * first audio stream is cut into `w0`, `w1`, ... like an audio file, on the video's own timeline.
 * The scene threshold and the floor are options and are part of the version and the loaded hash.
 * Without FFmpeg a video yields no views and is indexed by its text and fields alone.
 */
import { checkDeadline, readOptions } from "./deadline.ts";
import { constants } from "node:fs";
import { lstat, open, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type ConversionOptions, folderConversions } from "./conversion.ts";
import { GroveIndexError } from "./errors.ts";
import { isLicence } from "./public/provider.ts";
import { safeName, serializeProvenance } from "./public/save.ts";
import { FORMAT_FIELDS } from "./formats.ts";
import type { PassageModel } from "./passages.ts";
import { viewsOf } from "./views.ts";
import {
  type ListingOmission,
  type SidecarOmission,
  type LoadedDocument,
  type Source,
  type SourceDocument,
  type SourceOmission,
  SourceOmitted,
  isSidecarValue,
  matchesFieldType,
  sha256Hex,
} from "./source.ts";
import { checkFields, type Fields, type FieldValue } from "./store.ts";
import {
  audioDecoders,
  checkVideoOptions,
  mediaDocument,
  mediaOf,
  mediaVersion,
  resolveFfmpeg,
} from "./media.ts";

export const FOLDER_FIELDS: Fields = {
  ...FORMAT_FIELDS,
  folder: "string",
  name: "string",
  ext: "string",
  size: "number",
  media: "string",
  provider: "string",
  licence: "string",
  licenceVersion: "string",
  licenceUrl: "string",
  attribution: "string",
  landing: "string",
  creator: "string",
  mediaUrl: "string",
};

async function readSidecar(
  abs: string,
  id: string,
  declared: Fields,
  onLeftOut?: (entry: SidecarOmission) => void,
) {
  const path = join(dirname(abs), `.${basename(abs)}.public.json`);
  let bytes: Uint8Array;
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    bytes = await readFile(path, {
      signal: readOptions().signal,
      flag: constants.O_RDONLY | constants.O_NOFOLLOW,
    });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  const fields: Record<string, FieldValue> = {};
  const extra: Record<string, FieldValue | boolean> = {};
  const result = { fields, extra, poster: false, stamp: sha256Hex(bytes) };
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch (e) {
    if (onLeftOut) {
      onLeftOut({ id, reason: "invalid_json" });
      return result;
    }
    throw new GroveIndexError("invalid_input", `The public sidecar "${path}" is not JSON.`, {
      details: { path, error: e instanceof Error ? e.message : String(e) },
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    if (onLeftOut) {
      onLeftOut({ id, reason: "invalid_value" });
      return result;
    }
    throw new GroveIndexError("invalid_input", `The public sidecar "${path}" is not an object.`, {
      details: { path },
    });
  }
  const values = parsed as Record<string, unknown>;
  // save stores a video's poster as an image and records the original media in its provenance.
  result.poster =
    values.media === "video" &&
    typeof values.provider === "string" &&
    values.gidxPoster === basename(abs) &&
    basename(dirname(dirname(abs))) === "public" &&
    basename(dirname(abs)) === safeName(values.provider) &&
    typeof values.licence === "string" &&
    isLicence(values.licence) &&
    typeof values.attribution === "string" &&
    typeof values.landing === "string" &&
    URL.canParse(values.landing) &&
    Object.values(values).every((v) => typeof v === "string") &&
    Buffer.from(serializeProvenance(values)).equals(bytes);
  for (const [field, value] of Object.entries(values)) {
    if (result.poster && (field === "media" || field === "gidxPoster")) continue;
    if (["folder", "name", "ext", "size", "media"].includes(field)) {
      onLeftOut?.({ id, field, reason: "reserved_field" });
    } else if (!isSidecarValue(value)) {
      onLeftOut?.({ id, field, reason: "invalid_value" });
    } else if (Object.hasOwn(declared, field) && matchesFieldType(value, declared[field])) {
      fields[field] = value;
    } else {
      try {
        checkFields({ [field]: "string" });
        extra[field] = value;
      } catch {
        onLeftOut?.({ id, field, reason: "invalid_field" });
      }
    }
  }
  return result;
}

/** `file` resolved against `dir`; throws `invalid_input` when the result is outside `dir`. */
export function resolveInside(dir: string, file: string): string {
  const root = resolve(dir);
  const abs = resolve(root, file);
  const rel = relative(root, abs);
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new GroveIndexError("invalid_input", `"${file}" is not inside the folder.`, {
      hint: "Give a path relative to the folder, without `..`.",
      details: { folder: dir, file },
    });
  }
  return abs;
}

// The shortest v1 pointer has size 0 and no final newline. Git LFS probes at most 1 KiB.
function pointerSize(size: number): boolean {
  return size >= 125 && size <= 1024;
}

function isLfsPointer(bytes: Uint8Array): boolean {
  if (!pointerSize(bytes.length)) return false;
  return /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[\w.-]+ sha256:[0-9a-f]{64}\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize \d+(?:\r?\n)*$/.test(
    Buffer.from(bytes).toString("utf8"),
  );
}

/**
 * Whether a folder still holds exactly the files a sync recorded, by path, size, modification time
 * and public sidecar; it reads no file but sidecars and possible Git LFS pointers. Undefined when it
 * holds none of them, so another folder may have been indexed.
 */
export async function folderMatches(
  dir: string,
  recorded: { path: string; version: string }[],
): Promise<boolean | undefined> {
  const versions = new Map(recorded.map((r) => [r.path, r.version]));
  let known = 0;
  let same = true;
  const compare = async (relPath: string, sidecar: boolean) => {
    const abs = join(dir, relPath);
    const s = await stat(abs);
    const version = versions.get(relPath);
    if (version === undefined) {
      const { signal } = readOptions();
      if (!pointerSize(s.size) || !isLfsPointer(await readFile(abs, { signal }))) same = false;
      return;
    }
    known++;
    const stamp = sidecar ? (await readSidecar(abs, relPath, {}, () => {}))?.stamp : undefined;
    if (
      version.split(":", 2).join(":").split("+")[0] !== `${s.size}:${s.mtimeMs}` ||
      /\+([0-9a-f]{64})$/.exec(version)?.[1] !== stamp
    ) {
      same = false;
    }
  };
  const walk = async (rel: string): Promise<void> => {
    checkDeadline();
    const entries = await readdir(join(dir, rel), { withFileTypes: true });
    const names = new Set(entries.map((e) => e.name));
    const at = (name: string) => (rel === "" ? name : `${rel}/${name}`);
    const files = entries.filter((e) => e.isFile() && !e.name.startsWith("."));
    // Enough at a time to keep the file system busy, without a promise per file of a large folder.
    for (let i = 0; i < files.length; i += 64) {
      checkDeadline();
      await Promise.all(
        files.slice(i, i + 64).map((e) => compare(at(e.name), names.has(`.${e.name}.public.json`))),
      );
      if (!same && known > 0) return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) await walk(at(e.name));
      if (!same && known > 0) return;
    }
  };
  try {
    await walk("");
  } catch (error) {
    // A file or folder that went away while it was compared.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    same = false;
  }
  return known === 0 && versions.size > 0 ? undefined : same && known === versions.size;
}

export function folderSource(
  dir: string,
  options: {
    /** Continue on malformed JSON and report omitted files, fields and sidecars. */
    onLeftOut?: (entry: ListingOmission) => void;
    /** Additional declared columns when the index also serves other sources. */
    sidecarFields?: Fields;
    ffmpeg?: string;
    env?: NodeJS.ProcessEnv;
    sceneThreshold?: number;
    frameEveryS?: number;
    /** Where setup put FFmpeg. Default: the models folder of `env`. */
    modelsDir?: string;
  } & ConversionOptions = {},
): Source {
  const videoOptions = checkVideoOptions(options);
  const root = resolve(dir);
  const conversions = folderConversions(root, options);
  const NATIVE_IMAGES = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

  async function walk(
    rel: string,
    out: SourceDocument[],
    present: Set<string>,
    ffmpeg: () => string | null,
    onOmit?: (item: SourceOmission) => void,
    onSidecarOmit?: (item: SidecarOmission) => void,
  ): Promise<void> {
    checkDeadline();
    const entries = await readdir(join(root, rel), { withFileTypes: true });
    checkDeadline();
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      checkDeadline();
      if (e.name.startsWith(".")) continue;
      const relPath = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(relPath, out, present, ffmpeg, onOmit, onSidecarOmit);
      else if (e.isFile()) {
        const abs = join(root, relPath);
        const ext = extname(e.name).slice(1).toLowerCase();
        const s = await stat(abs);
        if (
          pointerSize(s.size) &&
          isLfsPointer(await readFile(abs, { signal: readOptions().signal }))
        ) {
          onOmit?.({ path: relPath, reason: "lfs_pointer" });
          continue;
        }
        checkDeadline();
        const sidecar = await readSidecar(
          abs,
          relPath,
          options.sidecarFields ?? FOLDER_FIELDS,
          onSidecarOmit,
        );
        // Audio FFmpeg would decode, while no FFmpeg is found, loads with no views: its version
        // records that, so the file is stale, and decoded, once FFmpeg appears.
        checkDeadline();
        const media = await mediaOf(abs);
        present.add(relPath);
        const native = NATIVE_IMAGES.has(ext) || media !== undefined;
        const plan = native ? undefined : await conversions.plan(relPath, abs, s);
        const imagePlan = NATIVE_IMAGES.has(ext)
          ? await conversions.plan(relPath, abs, s)
          : undefined;
        const conversion = imagePlan?.ocr ? imagePlan : plan;
        const producer = conversion?.producerVersion;
        checkDeadline();
        out.push({
          id: relPath,
          path: relPath,
          uri: pathToFileURL(abs).href,
          version: `${s.size}:${s.mtimeMs}${plan ? (plan.error ? `:unconverted:${plan.error.code}` : `:${plan.converter?.id}@${plan.converter?.revision}`) : ""}${producer ? `:groveconvert@${producer}` : ""}${conversion?.ocr ? ":ocr" : ""}${plan?.attachments ? ":attachments" : ""}${media ? mediaVersion(media, videoOptions, ffmpeg()) : ""}${sidecar ? `+${sidecar.stamp}` : ""}`,
          fields: {
            ...sidecar?.fields,
            folder: rel,
            name: basename(e.name),
            ext,
            size: s.size,
            media: sidecar?.poster ? "video" : plan ? "text" : (media ?? "image"),
          },
          ...(sidecar && Object.keys(sidecar.extra).length > 0 && { sidecar: sidecar.extra }),
          ...(plan
            ? {
                provenance: {
                  sourcePath: abs,
                  sha256: plan.sha256,
                  size: plan.size,
                  ...(plan.mediaType === undefined ? {} : { mediaType: plan.mediaType }),
                  ...(plan.converter
                    ? { converter: { id: plan.converter.id, revision: plan.converter.revision } }
                    : {}),
                },
              }
            : {}),
        });
      }
    }
  }

  return {
    origin: "folder",
    async list(onOmit, onSidecarOmit) {
      const ok = await stat(root).then(
        (s) => s.isDirectory(),
        () => false,
      );
      if (!ok) {
        throw new GroveIndexError("invalid_input", `"${dir}" is not a folder.`, {
          hint: "Give the path of an existing folder.",
          details: { folder: dir },
        });
      }
      const out: SourceDocument[] = [];
      let found: string | null | undefined;
      const present = new Set<string>();
      await walk(
        "",
        out,
        present,
        () => {
          if (found === undefined) found = resolveFfmpeg(options);
          return found;
        },
        onOmit ?? options.onLeftOut,
        onSidecarOmit && options.onLeftOut && onSidecarOmit !== options.onLeftOut
          ? (entry) => {
              onSidecarOmit(entry);
              options.onLeftOut?.(entry);
            }
          : (onSidecarOmit ?? options.onLeftOut),
      );
      checkDeadline();
      await conversions.prune(present);
      return out;
    },
    async load(doc: SourceDocument, model?: PassageModel): Promise<LoadedDocument> {
      const ext = extname(doc.path).slice(1).toLowerCase();
      const abs = resolveInside(root, doc.path);
      const media = await mediaOf(abs);
      // A recording that is gone is reported by its reader.
      const s = await stat(abs).catch((error) => {
        if (media === undefined) throw error;
        return undefined;
      });
      // A recording is never held whole.
      const bytes =
        media === undefined || (s && pointerSize(s.size))
          ? new Uint8Array(
              await readFile(abs).catch((error) => {
                if (media === undefined) throw error;
                return new Uint8Array();
              }),
            )
          : new Uint8Array();
      if (isLfsPointer(bytes)) {
        const omission: SourceOmission = { path: doc.path, reason: "lfs_pointer" };
        options.onLeftOut?.(omission);
        throw new SourceOmitted(omission);
      }
      if (!NATIVE_IMAGES.has(ext) && media === undefined) {
        const loaded = await conversions.load(doc.path, abs, s!, bytes);
        await conversions.persist();
        return {
          bytes,
          ...(loaded.plan.error && { problem: loaded.plan.error }),
          sha256: sha256Hex(
            loaded.plan.error || !loaded.key
              ? `unconverted:${loaded.plan.error?.code}:${loaded.plan.sha256}`
              : `convert:${loaded.key}`,
          ),
          // LiteParse's page screenshots come without bytes, so they cannot be embedded.
          views: loaded.document
            ? viewsOf(loaded.document, loaded.assets, doc.id, model).filter(
                (v) => v.kind !== "image" || v.image !== undefined,
              )
            : [],
        };
      }
      if (media !== undefined)
        return mediaDocument(media, { path: abs, within: root }, { ...options, ...videoOptions });
      const only = { bytes, views: [{ view: "", image: bytes }] };
      // Only the local OCR converter reads a native image: a hosted one is never called for it.
      if ((await conversions.plan(doc.path, abs, s!, bytes)).ocr !== true) return only;
      const loaded = await conversions.load(doc.path, abs, s!, bytes);
      await conversions.persist();
      if (loaded.plan.error || !loaded.document || !loaded.key || !loaded.plan.ocr) return only;
      const text = viewsOf(loaded.document, loaded.assets, doc.id, model).filter(
        (v) => v.kind !== "image",
      );
      return {
        bytes,
        sha256: sha256Hex(`convert:${loaded.key}`),
        views: [...only.views, ...text],
      };
    },
    decoders: () => audioDecoders(options),
    async forecastConversions(docs) {
      const items = [];
      for (const d of docs) {
        checkDeadline();
        const ext = extname(d.path).slice(1).toLowerCase();
        const abs = resolveInside(root, d.path);
        if (NATIVE_IMAGES.has(ext) || (await mediaOf(abs)) !== undefined) continue;
        items.push({ id: d.id, relPath: d.path, abs, stat: await stat(abs) });
      }
      checkDeadline();
      return conversions.forecast(items);
    },
    async hidden() {
      const count = { files: 0, folders: 0 };
      const look = async (dir: string): Promise<void> => {
        checkDeadline();
        const entries = await readdir(dir, { withFileTypes: true }).catch((e) => {
          if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw e;
        });
        const names = new Set(entries.map((e) => e.name));
        for (const e of entries) {
          if (!e.name.startsWith(".")) {
            if (e.isDirectory()) await look(join(dir, e.name));
          } else if (e.isDirectory()) count.folders++;
          // A sidecar is read with the file it describes.
          else if (e.isFile() && !names.has(/^\.(.+)\.public\.json$/.exec(e.name)?.[1] ?? "")) {
            count.files++;
          }
        }
      };
      await look(root);
      return count;
    },
    conversionStatus: () => conversions.status(),
    forget: ({ rebuild }) => conversions.forget(rebuild),
  };
}
