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
import { availableViews, textImage, missingMedia } from "./text-image.ts";
import type { Stats } from "node:fs";
import { checkDeadline, readOptions } from "./deadline.ts";
import { type FileHandle, lstat, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type ConversionOptions, folderConversions, isNativeImage } from "./conversion.ts";
import { GroveIndexError } from "./errors.ts";
import {
  identity,
  insideFolder,
  isMissing,
  type Listing,
  openListed,
  realFolders,
} from "./inside.ts";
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
  problemOf,
  sha256Hex,
  viewSha256,
  unreadable,
} from "./source.ts";
import { checkFields, type Fields, type FieldValue } from "./store.ts";
import {
  audioDecoders,
  checkVideoOptions,
  mediaDocument,
  mediaIn,
  mediaKind,
  type VideoOptions,
  type FfmpegLookup,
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

/** A file's bytes, from one opened for it. */
async function contents(opened: () => Promise<FileHandle>): Promise<Uint8Array> {
  const file = await opened();
  try {
    return new Uint8Array(await file.readFile({ signal: readOptions().signal }));
  } finally {
    await file.close();
  }
}

/** Whether an error says that a file went away since its folder was read, or is another now. */
const isGone = (error: unknown) =>
  isMissing(error) || (error instanceof GroveIndexError && error.details.reason === "changed");

const isUnopened = (error: unknown): error is GroveIndexError =>
  error instanceof GroveIndexError && error.details.reason === "not_opened";

async function readSidecar(
  real: string[],
  abs: string,
  id: string,
  declared: Fields,
  onLeftOut?: (entry: SidecarOmission) => void,
) {
  const path = join(dirname(abs), `.${basename(abs)}.public.json`);
  let bytes: Uint8Array;
  try {
    if (!(await lstat(path)).isFile()) return undefined;
    bytes = await contents(() => openListed(path, real));
  } catch (e) {
    if (isGone(e)) return undefined;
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

const fileStamp = (version: string) => version.split(":", 2).join(":").split("+")[0];

/**
 * Whether a folder still holds exactly the files a sync recorded, by path, size, modification time
 * and public sidecar; it reads no file but sidecars and possible Git LFS pointers. Undefined when it
 * holds none of them, so another folder may have been indexed.
 */
export async function folderMatches(
  dir: string,
  recorded: { id: string; version: string }[],
): Promise<boolean | undefined> {
  const versions = new Map(recorded.map((r) => [r.id, r.version]));
  let known = 0;
  let same = true;
  let real: string[] = [];
  const compare = async (relPath: string, listedAt: string, sidecar: boolean) => {
    const abs = join(dir, relPath);
    const s = await lstat(listedAt);
    const version = versions.get(relPath);
    if (version === undefined) {
      if (!pointerSize(s.size) || !isLfsPointer(await contents(() => openListed(abs, real))))
        same = false;
      return;
    }
    known++;
    const stamp = sidecar
      ? (await readSidecar(real, abs, relPath, {}, () => {}))?.stamp
      : undefined;
    if (
      fileStamp(version) !== `${s.size}:${s.mtimeMs}` ||
      /\+([0-9a-f]{64})$/.exec(version)?.[1] !== stamp
    ) {
      same = false;
    }
  };
  const walk = async (rel: string): Promise<void> => {
    checkDeadline();
    await listFolder(dir, rel, real[0]!, (folder) => compareAll(rel, folder));
  };
  const compareAll = async (rel: string, { entries, at: listedAt }: Listing): Promise<void> => {
    const names = new Set(entries.map((e) => e.name));
    const at = (name: string) => (rel === "" ? name : `${rel}/${name}`);
    const files = entries.filter((e) => e.isFile() && !e.name.startsWith("."));
    // Enough at a time to keep the file system busy, without a promise per file of a large folder.
    for (let i = 0; i < files.length; i += 64) {
      checkDeadline();
      await Promise.all(
        files
          .slice(i, i + 64)
          .map((e) => compare(at(e.name), listedAt(e.name), names.has(`.${e.name}.public.json`))),
      );
      if (!same && known > 0) return;
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".")) await walk(at(e.name));
      if (!same && known > 0) return;
    }
  };
  try {
    real = [await realpath(dir)];
    await walk("");
  } catch (error) {
    // A file that can't be read, or a file or folder that went away while it was compared.
    if (!isGone(error) && !isUnopened(error)) throw error;
    same = false;
  }
  return known === 0 && versions.size > 0 ? undefined : same && known === versions.size;
}

/** Lists the folder `rel` of `dir`, whose real path is `real`. The folder itself may be a link. */
async function listFolder<T>(
  dir: string,
  rel: string,
  real: string,
  use: (listing: Listing) => Promise<T>,
): Promise<T> {
  if (rel !== "") return insideFolder(join(dir, rel), real, use);
  return use({
    entries: await readdir(dir, { withFileTypes: true }),
    at: (name) => join(dir, name),
  });
}

export async function checkFolder(dir: string): Promise<void> {
  const ok = await stat(resolve(dir)).then(
    (s) => s.isDirectory(),
    () => false,
  );
  if (!ok) {
    throw new GroveIndexError("invalid_input", `"${dir}" is not a folder.`, {
      hint: "Give the path of an existing folder.",
      details: { folder: dir },
    });
  }
}

/** Check names and versions before the normal listing reads files for format detection. */
export async function needsFolderModel(
  dir: string,
  versions: ReadonlyMap<string, string>,
  embedsText: boolean,
  options: VideoOptions & FfmpegLookup,
): Promise<boolean> {
  await checkFolder(dir);
  const real = await realpath(dir);
  const possiblePointers: string[] = [];
  let ffmpeg: string | null | undefined;
  async function walk(rel: string): Promise<boolean> {
    checkDeadline();
    return listFolder(dir, rel, real, async ({ entries, at }) => {
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const path = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (await walk(path)) return true;
          continue;
        }
        if (!e.isFile()) continue;
        let videoVersion: string | undefined;
        if (!embedsText && !isNativeImage(path)) {
          if (mediaKind(path) !== "video") continue;
          if (ffmpeg === undefined) ffmpeg = resolveFfmpeg(options);
          if (!ffmpeg) continue;
          videoVersion = mediaVersion("video", checkVideoOptions(options), ffmpeg);
        }
        const previous = versions.get(path);
        const s = await lstat(at(e.name));
        if (!s.isFile()) continue;
        const stamp = `${s.size}:${s.mtimeMs}`;
        if (
          previous &&
          !previous.endsWith(":unread") &&
          fileStamp(previous) === stamp &&
          (!videoVersion || previous.split("+")[0] === stamp + videoVersion)
        )
          continue;
        if (!pointerSize(s.size)) return true;
        possiblePointers.push(join(dir, path));
      }
      return false;
    });
  }
  if (await walk("")) return true;
  // Only probe pointer-sized candidates if no other file already requires the model.
  for (const path of possiblePointers) {
    checkDeadline();
    try {
      if (!isLfsPointer(await contents(() => openListed(path, [real])))) return true;
    } catch (error) {
      if (!isGone(error) && !isUnopened(error)) throw error;
    }
  }
  return false;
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
  return createFolderSource(dir, options);
}

export function createFolderSource(
  dir: string,
  options: NonNullable<Parameters<typeof folderSource>[1]> & {
    checkImages?: (hashes: string[]) => Promise<void>;
  },
  secrets?: Pick<import("./remove-secrets.ts").SecretRemoval, "canonical">,
): Source {
  const videoOptions = checkVideoOptions(options);
  const root = resolve(dir);
  const conversions = folderConversions(root, options, secrets);
  /** The files as they were listed, by path: a recording is read only while it is the same. */
  const listed = new Map<string, string>();

  /** What could not be read as it was listed, by path. */
  const unopened = new Map<string, GroveIndexError>();
  /** The folder's real path, as of its last listing. */
  let real: string[] | undefined;

  /** Opens a file of the folder. */
  const openFile = async (abs: string) => openListed(abs, real ?? (await realFolders([root])));

  async function walk(
    rel: string,
    out: SourceDocument[],
    present: Set<string>,
    ffmpeg: () => string | null,
    onOmit?: (item: SourceOmission) => void,
    onSidecarOmit?: (item: SidecarOmission) => void,
  ): Promise<void> {
    checkDeadline();
    await listFolder(root, rel, real![0]!, (folder) =>
      describeAll(rel, folder, out, present, ffmpeg, onOmit, onSidecarOmit),
    );
  }

  async function describeAll(
    rel: string,
    { entries, at }: Listing,
    out: SourceDocument[],
    present: Set<string>,
    ffmpeg: () => string | null,
    onOmit?: (item: SourceOmission) => void,
    onSidecarOmit?: (item: SidecarOmission) => void,
  ): Promise<void> {
    checkDeadline();
    const names = new Set(entries.map((e) => e.name));
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      checkDeadline();
      if (e.name.startsWith(".")) continue;
      const relPath = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) await walk(relPath, out, present, ffmpeg, onOmit, onSidecarOmit);
      else if (e.isFile())
        await list(e.name, relPath).catch((error) => {
          // It went away since its folder was read.
          if (!isGone(error)) throw error;
        });
    }
    async function list(name: string, relPath: string) {
      const abs = join(root, relPath);
      const ext = extname(name).slice(1).toLowerCase();
      const s = await lstat(at(name));
      // As a link is passed over, so is a file that has become one.
      if (!s.isFile()) return;
      let file: FileHandle | undefined;
      try {
        await describe(name, relPath, abs, ext, s, async () => (file ??= await openFile(abs)));
      } catch (error) {
        if (!isUnopened(error)) throw error;
        // Listed all the same, so that what the index holds of it stays. `load` reports it.
        unopened.set(relPath, error);
        present.add(relPath);
        out.push({
          id: relPath,
          path: relPath,
          uri: pathToFileURL(abs).href,
          version: `${s.size}:${s.mtimeMs}:unread`,
          fields: {
            folder: rel,
            name: basename(name),
            ext,
            size: s.size,
            media: isNativeImage(relPath) ? "image" : "text",
          },
        });
      } finally {
        await file?.close();
      }
    }
    async function describe(
      name: string,
      relPath: string,
      abs: string,
      ext: string,
      s: Stats,
      opened: () => Promise<FileHandle>,
    ) {
      let bytes: Uint8Array | undefined;
      const read = async () =>
        (bytes ??= new Uint8Array(
          await (await opened()).readFile({ signal: readOptions().signal }),
        ));
      if (pointerSize(s.size) && isLfsPointer(await read())) {
        onOmit?.({ path: relPath, reason: "lfs_pointer" });
        return;
      }
      checkDeadline();
      const sidecar = names.has(`.${name}.public.json`)
        ? await readSidecar(
            real!,
            abs,
            relPath,
            options.sidecarFields ?? FOLDER_FIELDS,
            onSidecarOmit,
          )
        : undefined;
      // Audio FFmpeg would decode, while no FFmpeg is found, loads with no views: its version
      // records that, so the file is stale, and decoded, once FFmpeg appears.
      checkDeadline();
      const media = await mediaIn(abs, opened);
      present.add(relPath);
      listed.set(relPath, identity(s));
      const conversion = media === undefined ? await conversions.plan(relPath, s, read) : undefined;
      const plan = isNativeImage(relPath) ? undefined : conversion;
      const producer = conversion?.producerVersion;
      const conversionVersion = [
        plan?.error
          ? `:unconverted:${plan.error.code}`
          : plan?.converter
            ? `:${plan.converter.id}@${plan.converter.revision}`
            : "",
        conversion?.key ? `:${conversion.key}` : "",
        producer ? `:groveconvert@${producer}` : "",
        conversion?.ocr ? ":ocr" : "",
        plan?.attachments ? ":attachments" : "",
      ].join("");
      checkDeadline();
      out.push({
        id: relPath,
        path: relPath,
        uri: pathToFileURL(abs).href,
        version: `${s.size}:${s.mtimeMs}${conversionVersion}${media ? mediaVersion(media, videoOptions, ffmpeg()) : ""}${sidecar ? `+${sidecar.stamp}` : ""}`,
        fields: {
          ...sidecar?.fields,
          folder: rel,
          name: basename(name),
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

  return {
    origin: "folder",
    withSecretRemoval: (removal) => createFolderSource(dir, options, removal),
    async list(onOmit, onSidecarOmit) {
      await checkFolder(dir);
      real = [await realpath(root)];
      unopened.clear();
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
      if (textImage() && ["audio", "image", "video"].includes(String(doc.fields?.media))) {
        return {
          bytes: new Uint8Array(),
          sha256: sha256Hex("unread"),
          views: [],
          problem: { ...problemOf(missingMedia()), again: true },
        };
      }
      const abs = resolveInside(root, doc.path);
      let s: Stats;
      let media: "audio" | "video" | undefined;
      let bytes = new Uint8Array();
      try {
        const closed = unopened.get(doc.path);
        if (closed) throw closed;
        // One that is written while it is read is read once more. The next run reads it again.
        for (let tries = 2; ; ) {
          const file = await openFile(abs);
          try {
            s = await file.stat();
            media = await mediaIn(abs, async () => file);
            // A recording is never held whole.
            if (media === undefined || pointerSize(s.size))
              bytes = new Uint8Array(await file.readFile({ signal: readOptions().signal }));
            if (--tries === 0 || identity(await file.stat()) === identity(s)) break;
          } finally {
            await file.close();
          }
        }
      } catch (error) {
        if (!unreadable(error)) throw error;
        return {
          bytes: new Uint8Array(),
          sha256: sha256Hex("unread"),
          views: [],
          problem: problemOf(error),
        };
      }
      if (isLfsPointer(bytes)) {
        const omission: SourceOmission = { path: doc.path, reason: "lfs_pointer" };
        options.onLeftOut?.(omission);
        throw new SourceOmitted(omission);
      }
      if (!isNativeImage(doc.path) && media === undefined) {
        const loaded = await conversions.load(doc.path, s, bytes);
        await conversions.persist();
        // LiteParse's page screenshots come without bytes, so they cannot be embedded.
        const content = availableViews(
          loaded.document
            ? viewsOf(loaded.document, loaded.assets, doc.id, model).filter(
                (v) => v.kind !== "image" || v.image !== undefined,
              )
            : [],
        );
        // Embedded pictures become known here, before the rest of the sync batch converts.
        if (options.checkImages) {
          const hashes = content.views.filter((v) => v.kind === "image").map(viewSha256);
          if (hashes.length) await options.checkImages(hashes);
        }
        return {
          bytes,
          ...(loaded.plan.error && { problem: loaded.plan.error }),
          sha256: sha256Hex(
            loaded.plan.error || !loaded.key
              ? `unconverted:${loaded.plan.error?.code}:${loaded.plan.sha256}`
              : `convert:${loaded.key}`,
          ),
          ...content,
        };
      }
      if (media !== undefined)
        return mediaDocument(
          media,
          { path: abs, within: root, listed: listed.get(doc.path) ?? identity(s) },
          { ...options, ...videoOptions },
        );
      const only = { bytes, views: [{ view: "", image: bytes }] };
      const loaded = await conversions.load(doc.path, s, bytes);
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
    async forecastConversions(docs, pendingViews) {
      const items = [];
      for (const d of docs) {
        checkDeadline();
        const abs = resolveInside(root, d.path);
        // What can't be read costs nothing to convert.
        const s = await lstat(abs).catch(() => undefined);
        if (!s?.isFile() || unopened.has(d.path)) continue;
        let seen: Stats;
        try {
          const file = await openFile(abs);
          try {
            seen = await file.stat();
            if ((await mediaIn(abs, async () => file)) !== undefined) continue;
          } finally {
            await file.close();
          }
        } catch (error) {
          if (unreadable(error)) continue;
          throw error;
        }
        items.push({
          id: d.id,
          relPath: d.path,
          stat: seen,
          read: () => contents(() => openFile(abs)),
        });
      }
      checkDeadline();
      return conversions.forecast(items, pendingViews);
    },
    async hidden() {
      const count = { files: 0, folders: 0 };
      const [real] = await realFolders([root]);
      if (real === undefined) return count;
      const look = async (rel: string): Promise<void> => {
        checkDeadline();
        const entries = await listFolder(root, rel, real, async (folder) => folder.entries);
        const names = new Set(entries.map((e) => e.name));
        for (const e of entries) {
          if (!e.name.startsWith(".")) {
            if (e.isDirectory()) await look(join(rel, e.name));
          } else if (e.isDirectory()) count.folders++;
          // A sidecar is read with the file it describes.
          else if (e.isFile() && !names.has(/^\.(.+)\.public\.json$/.exec(e.name)?.[1] ?? "")) {
            count.files++;
          }
        }
      };
      await look("");
      return count;
    },
    conversionStatus: () => conversions.status(),
    forget: ({ rebuild }) => conversions.forget(rebuild),
  };
}
