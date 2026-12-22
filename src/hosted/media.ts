import { readHeader } from "@clockgrove/groveconvert/media";
import { GroveIndexError } from "../errors.ts";

export const base64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
export const dataUri = (mime: string, b: Uint8Array) => `data:${mime};base64,${base64(b)}`;

/** Width times height from an image's header; undefined when the header does not say. */
export function imagePixels(bytes: Uint8Array): number | undefined {
  const { width, height } = readHeader(bytes) ?? {};
  return width && height ? width * height : undefined;
}

/** A clip's length in seconds from its header; undefined when the header does not say. */
export const mediaSeconds = (bytes: Uint8Array): number | undefined => readHeader(bytes)?.durationS;

/** What a service calls each media type it takes, by the type GroveConvert reads from the bytes. */
type Accepted<T extends string> = Readonly<Record<string, T>>;

/** The service's name for these bytes; any other type is refused before anything is sent. */
export function nameFor<T extends string>(accepted: Accepted<T>, bytes: Uint8Array): T {
  const type = readHeader(bytes)?.mediaType;
  const name = type === undefined ? undefined : accepted[type];
  if (name !== undefined) return name;
  const names = [...new Set(Object.values(accepted))].join(", ");
  throw new GroveIndexError(
    "unsupported_media",
    `The hosted model takes ${names}, not ${type ?? "this file"}.`,
  );
}

const same = <T extends string>(...types: T[]) =>
  Object.fromEntries(types.map((t) => [t, t])) as Record<string, T>;

const IMAGES = same("image/png", "image/jpeg", "image/webp", "image/gif");
// An MP4 that holds only sound may not say so in its header.
const AUDIO = {
  ...same("audio/wav", "audio/mpeg", "audio/aac", "audio/flac", "audio/ogg", "audio/mp4"),
  "video/mp4": "audio/mp4",
};
const VIDEO = same("video/mp4", "video/quicktime", "video/webm");

export const imageMime = (bytes: Uint8Array): string => nameFor(IMAGES, bytes);
export const audioMime = (bytes: Uint8Array): string => nameFor(AUDIO, bytes);
export const videoMime = (bytes: Uint8Array): string => nameFor(VIDEO, bytes);

/** The three audio formats Bedrock and Workers AI take. */
export const audioFormat = (bytes: Uint8Array) =>
  nameFor({ "audio/mpeg": "mp3", "audio/wav": "wav", "audio/ogg": "ogg" }, bytes);
