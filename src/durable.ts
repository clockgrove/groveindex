import { mkdir, open, readdir, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { GroveIndexError } from "./errors.ts";
import type * as Lance from "@lancedb/lancedb";

const sync = { local_fsync: "true" };

/**
 * Connects to the LanceDB tables of a folder: a commit is on the disk when it returns, and a read
 * sees the newest version, whichever program wrote it.
 *
 * Each table is given `local_fsync` as it is made or opened. LanceDB ignores it on a connection to
 * a path. On one to a `file://` URL it also makes a folder by the encoded path's name, such as
 * `my%20photos` beside `my photos`, and fails where it may not make one.
 */
export async function connectFolder(
  lancedb: Pick<typeof Lance, "connect">,
  dir: string,
  session?: Lance.Session,
): Promise<Lance.Connection> {
  const db = await lancedb.connect(dir, {
    readConsistencyInterval: 0,
    ...(session && { session }),
  });
  const { createTable, createEmptyTable, openTable } = db;
  return Object.assign(db, {
    createTable: (name: string, data: Lance.Data, options?: Partial<Lance.CreateTableOptions>) =>
      createTable.call(db, name, data, undefined, { ...options, storageOptions: sync }),
    createEmptyTable: (
      name: string,
      schema: Lance.SchemaLike,
      options?: Partial<Lance.CreateTableOptions>,
    ) => createEmptyTable.call(db, name, schema, undefined, { ...options, storageOptions: sync }),
    openTable: (name: string) => openTable.call(db, name, undefined, { storageOptions: sync }),
  });
}

/**
 * Forces the names in a folder to the disk, and those in each folder above it as far as `top`, so
 * that new files and folders are found after a power cut.
 */
export async function syncFolders(folder: string, top?: string): Promise<void> {
  // Windows cannot open a folder to sync it.
  if (process.platform === "win32") return;
  const last = top && resolve(top);
  for (let path = resolve(folder); ; path = dirname(path)) {
    try {
      const handle = await open(path, "r");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch (error) {
      // A folder above that this process may not open is not one it made.
      if (path === resolve(folder) || (error as NodeJS.ErrnoException).code === "EIO") throw error;
      return;
    }
    if (path === last || path === dirname(path)) return;
  }
}

/**
 * Makes the folder `dir` when it is missing, for this process's account alone: nobody else on the
 * machine can read it. A folder that is there keeps the access it has, and so do those above it.
 * Windows has no such mode: there a folder takes its access from the one above.
 */
export async function privateFolder(dir: string): Promise<void> {
  const make = () => mkdir(dir, { mode: 0o700 });
  await make()
    .catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      await mkdir(dirname(resolve(dir)), { recursive: true });
      await make();
    })
    .catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
      // Fails when it is no folder.
      await mkdir(dir, { recursive: true });
    });
  if (basename(resolve(dir)) === ".gidx") {
    await writeFile(join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
      },
    );
  }
}

/** Deletes a file or folder. One that another program holds open for a moment is tried a few times. */
export const deleted = (path: string): Promise<void> =>
  rm(path, { recursive: true, force: true, maxRetries: 3 });

/** The free bytes of the disk that holds `dir`, for a program that is not root. */
export async function freeBytes(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir);
  return bavail * bsize;
}

/** What a file or folder that went while it was looked for gives; any other failure is thrown. */
const unlessGone = (error: NodeJS.ErrnoException) => {
  if (error.code !== "ENOENT") throw error;
  return undefined;
};

/**
 * The bytes of the files under `dir`; 0 when there is none. A file with two names there counts once.
 * Fails when a part of it cannot be read: a sum without that part would be too small.
 */
export async function folderBytes(dir: string): Promise<number> {
  let bytes = 0;
  const linked = new Set<string>();
  // Folder by folder: a recursive listing fails whole when one folder goes meanwhile.
  const folders = [dir];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop())
    for (const entry of (await readdir(folder, { withFileTypes: true }).catch(unlessGone)) ?? []) {
      const path = join(folder, entry.name);
      // The file system's own, at the root of a disk: only root can read it.
      if (entry.isDirectory() && !(folder === dir && entry.name === "lost+found"))
        folders.push(path);
      if (!entry.isFile()) continue;
      const found = await stat(path).catch(unlessGone);
      if (!found) continue;
      if (found.nlink > 1) {
        const file = `${found.dev}:${found.ino}`;
        if (linked.has(file)) continue;
        linked.add(file);
      }
      bytes += found.size;
    }
  return bytes;
}

/** The file systems of Linux that reach a disk over a network: NFS, SMB and CIFS, 9p, AFS, Ceph, Lustre. */
const NETWORK = new Set([
  0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0x01021997, 0x5346414f, 0x00c36400, 0x0bd00bd0,
]);

/**
 * Refuses an index folder on a network drive: the ledger's locks are not reliable there. Linux
 * says what a folder's file system is; on Windows a path to a share is refused.
 */
export async function refuseNetworkDrive(
  dir: string,
  type: (dir: string) => Promise<number> = async (dir) => (await statfs(dir)).type,
): Promise<void> {
  const share = process.platform === "win32" && /^[\\/]{2}[^\\/.?]/.test(resolve(dir));
  const network = share || (process.platform === "linux" && NETWORK.has((await type(dir)) >>> 0));
  if (network)
    throw new GroveIndexError(
      "store_settings_invalid",
      `The index folder ${dir} is on a network drive.`,
      { hint: "Keep the index on a disk attached to this machine.", details: { path: dir } },
    );
}
