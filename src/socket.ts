import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { once } from "node:events";
import { GroveIndexError } from "./errors.ts";
import { hold } from "./ledger-lock.ts";

export async function listenSocket(server: Server, name: string) {
  const windows = process.platform === "win32";
  const path = windows ? name : resolve(name);
  const busy = () => new GroveIndexError("store_locked", `The socket ${path} is in use.`);
  // Windows owns the pipe until the listener closes. Unix leaves a socket after SIGKILL.
  const lock = windows ? undefined : hold(`${path}.lock`);
  if (!windows && !lock) throw busy();
  try {
    if (!windows) {
      const existing = lstatSync(path, { throwIfNoEntry: false });
      if (existing) {
        if (!existing.isSocket()) throw busy();
        unlinkSync(path);
      }
    }
    server.keepAliveTimeout = 0;
    server.listen({ path });
    await once(server, "listening");
    if (!windows) chmodSync(path, 0o600);
    server.once("close", () => lock?.release());
  } catch (error) {
    if (server.listening) server.close();
    lock?.release();
    if (["EADDRINUSE", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw busy();
    throw error;
  }
}
