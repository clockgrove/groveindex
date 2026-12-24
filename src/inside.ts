/** Opens the files of a folder, so that what is read is the file that was listed. */
import type { Stats } from "node:fs";
import { type FileHandle, readlink, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { GroveIndexError } from "./errors.ts";
import { OPEN_FILES, openRegular } from "./sandbox.ts";
import { changed } from "./source.ts";

/** What tells a file from another one, and from itself after a change. */
export const identity = (s: Stats): string => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;

/** On Linux the path an open file has of its own. */
export const ownPath = (file: FileHandle): string | undefined =>
  process.platform === "linux" ? OPEN_FILES + file.fd : undefined;

/** Opens a regular file that lies in one of the folders `within`. */
export async function openInside(path: string, within: string[]): Promise<FileHandle> {
  const file = await openRegular(path);
  try {
    const own = ownPath(file);
    const at = await (own ? readlink(own).catch(() => realpath(path)) : realpath(path));
    for (const folder of within) if (at.startsWith(join(await realpath(folder), sep))) return file;
    throw new Error("The file is not inside the folder.");
  } catch (error) {
    await file.close();
    throw error;
  }
}

/** Opens a file whose real path lies in one of the folders `within`. */
export const openReal = async (path: string, within: string[]): Promise<FileHandle> =>
  openInside(await realpath(path), within);

/** The bytes of a file whose real path lies in one of the folders `within`. */
export async function readInside(
  path: string,
  within: string[],
  limit = (_size: number) => {},
): Promise<Buffer> {
  const file = await openReal(path, within);
  try {
    limit((await file.stat()).size);
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Why a listed file can't be opened: it is gone or another one now, or it can't be read. */
export function notOpened(cause: unknown): GroveIndexError {
  const code = (cause as NodeJS.ErrnoException).code;
  if (code === undefined || ["ENOENT", "ENOTDIR", "ELOOP"].includes(code)) return changed();
  return new GroveIndexError("decode_failed", "The file can't be opened.", {
    details: { reason: "not_opened" },
    cause,
  });
}
