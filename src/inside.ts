/** Opens the files of a folder, so that what is read is the file that was listed. */
import { constants, type Dirent, existsSync, readlinkSync, type Stats } from "node:fs";
import { type FileHandle, open, readdir, realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { GroveIndexError } from "./errors.ts";
import { OPEN_FILES, openRegular } from "./sandbox.ts";
import { changed } from "./source.ts";

/** What tells a file from another one, and from itself after a change. */
export const identity = (s: Stats): string => `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;

/** On Linux the path an open file has of its own. */
export const ownPath = (file: FileHandle): string | undefined =>
  process.platform === "linux" ? OPEN_FILES + file.fd : undefined;

/** Whether an error of the file system says that a path does not exist. */
export const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** The real paths of the folders that exist. */
export async function realFolders(folders: string[]): Promise<string[]> {
  const real: string[] = [];
  for (const folder of folders)
    try {
      real.push(await realpath(folder));
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  return real;
}

const isIn = (path: string, folders: string[]) =>
  folders.some((f) => path.startsWith(join(f, sep)));

/** The real path of an open file. On Linux the kernel answers from memory. */
async function realPathOf(file: FileHandle, path: string): Promise<string> {
  const own = ownPath(file);
  if (own)
    try {
      return readlinkSync(own);
    } catch {
      // No /proc.
    }
  return realpath(path);
}

/** A folder while it is listed. */
export interface Listing {
  entries: Dirent[];
  /** The path of an entry, for its size and times. */
  at: (name: string) => string;
}

/**
 * Lists a folder below `root`, a real path, for `use`. On Linux the opened folder itself is read, and
 * `at` leads through it, so that another folder or a link put in its place shows nothing. The folder
 * holds nothing when it is gone or leads elsewhere.
 */
export async function insideFolder<T>(
  path: string,
  root: string,
  use: (listing: Listing) => Promise<T>,
): Promise<T> {
  const { O_RDONLY, O_DIRECTORY = 0, O_NOFOLLOW = 0 } = constants;
  let folder: FileHandle | undefined;
  let own: string | undefined;
  let entries: Dirent[] = [];
  try {
    try {
      if (process.platform === "linux")
        folder = await open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
      own = folder && existsSync(OPEN_FILES) ? ownPath(folder) : undefined;
      const read = await readdir(own ?? path, { withFileTypes: true });
      const real = own ? readlinkSync(own) : await realpath(path);
      if (isIn(real, [root])) entries = read;
    } catch (error) {
      if (!isMissing(error) && (error as NodeJS.ErrnoException).code !== "ELOOP") throw error;
    }
    return await use({ entries, at: (name) => join(own ?? path, name) });
  } finally {
    await folder?.close();
  }
}

/** Opens a regular file that lies in one of the folders `within`. */
export const openInside = async (path: string, within: string[]): Promise<FileHandle> =>
  openIn(path, await realFolders(within));

/** Opens a regular file that lies in one of `folders`, which are real paths. */
export async function openIn(path: string, folders: string[]): Promise<FileHandle> {
  const file = await openRegular(path);
  try {
    if (isIn(await realPathOf(file, path), folders)) return file;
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

/** `openIn`, with the reason when the file can't be opened. */
export const openListed = (path: string, folders: string[]): Promise<FileHandle> =>
  openIn(path, folders).catch((cause) => {
    throw notOpened(cause);
  });
