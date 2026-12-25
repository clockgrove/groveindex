/** What a test looks through for text that is to be gone from a folder. */
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/** Every file of a folder: its name and its bytes. */
export async function filesOf(dir: string) {
  const found: { name: string; bytes: Buffer }[] = [];
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    // A lock file, or the journal that is beside it while it is held.
    if (!entry.isFile() || /\.lock(-journal)?$/.test(entry.name)) continue;
    const name = join(entry.parentPath, entry.name);
    const bytes = entry.name.startsWith("ledger.db") ? readApart(name) : await readFile(name);
    found.push({ name, bytes });
  }
  return found;
}

/** Reads a file of the ledger in another process: closing one here would drop its locks. */
export function readApart(name: string): Buffer {
  const { status, error, stdout, stderr } = spawnSync("cat", [name], { maxBuffer: 1 << 30 });
  if (error || status !== 0)
    throw new Error(`${name} could not be read: ${error?.message ?? stderr}`, { cause: error });
  return stdout;
}

/** The forms bytes can take in a file: as they are, and in base64 at each of its three offsets. */
export function forms(bytes: Buffer): Buffer[] {
  const encoded = [0, 1, 2].map((skip) => {
    const whole = bytes.subarray(skip, skip + Math.floor((bytes.length - skip) / 3) * 3);
    return Buffer.from(whole.toString("base64"));
  });
  return [bytes, ...encoded];
}
