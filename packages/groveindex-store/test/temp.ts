import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export async function tempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), `groveindex-store-${prefix}-`));
}

export const cleanup = (...dirs: string[]) =>
  // Windows refuses to remove a folder for a moment after it was last read (EPERM or EBUSY);
  // `rm` retries those itself when given a retry count.
  Promise.all(
    dirs.map((d) => rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })),
  );
