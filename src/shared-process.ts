import { randomUUID } from "node:crypto";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { globalOptions } from "./cli.ts";
import { GroveIndexError } from "./errors.ts";
import { createKey } from "./keys.ts";
import { hold } from "./ledger-lock.ts";
import { localTextEmbedder } from "./local-endpoint.ts";
import { type RunningServer, startServer } from "./server.ts";
import { openSurfaceIndex, closeIndex } from "./surface.ts";
import type { RecordFile, Start } from "./shared.ts";

// IPC bridges the gap before the first socket connects, even if the starter dies.
const armed = Promise.withResolvers<void>();
process.once("disconnect", armed.resolve);
const send = (message: unknown) => {
  if (process.connected) process.send!(message);
};

async function run({ base, settings, source }: Start) {
  const lock = hold(base + ".lock");
  if (!lock) return send({ busy: true });
  let server: RunningServer | undefined;
  let index: Awaited<ReturnType<typeof openSurfaceIndex>> | undefined;
  let directory: string | undefined;
  const record = base + ".json";
  try {
    const { program: root, globals } = globalOptions({ stdout: () => {}, stderr: () => {} });
    for (const [name, value] of Object.entries(settings))
      root.setOptionValueWithSource(name, value, "cli");
    const o = globals(root);
    const { entry, secret } = createKey({ scope: "write", label: "shared" });
    let socket = "\\\\.\\pipe\\" + randomUUID();
    if (process.platform !== "win32") {
      const parent = Buffer.byteLength(dirname(base)) < 83 ? dirname(base) : tmpdir();
      directory = await mkdtemp(join(parent, "gidx-"));
      socket = join(directory, "s");
      if (Buffer.byteLength(socket) > 103) throw Error("Shared socket path is too long.");
    }
    const stopped = Promise.withResolvers<void>();
    if (source)
      index = await openSurfaceIndex({ ...o, folder: source.folder, index: source.index });
    server = await startServer({
      socket,
      keys: [entry],
      ...(index ? { indexes: [index] } : { store: { dir: settings.index } }),
      showPaths: true,
      mcpSync: !!source,
      collection: o.collection,
      embedder: o.embedder,
      models: o.models,
      spaces: !index && o.textEndpoint ? [await localTextEmbedder(o.textEndpoint)] : o.spaces,
      speech: o.speech,
      language: o.language,
      reranker: o.reranker,
      rerankWith: o.rerankWith,
      convertWith: o.convertWith,
      embedWords: o.embedWords,
      removeSecrets: o.removeSecrets,
      shared: { armed: armed.promise, stop: stopped.resolve },
    });
    const data: RecordFile = { pid: process.pid, key: secret, socket };
    const temporary = record + ".tmp";
    await rm(temporary, { force: true });
    await writeFile(temporary, JSON.stringify(data), { mode: 0o600, flag: "wx" });
    await rename(temporary, record);
    send({ ready: true });
    await stopped.promise;
  } finally {
    try {
      const closing = server?.close();
      await rm(record, { force: true });
      await closing;
      if (index) await closeIndex(index);
      if (directory) await rm(directory, { recursive: true, force: true });
    } finally {
      lock.release();
    }
  }
}
process.once("message", (message: Start) => {
  void run(message).catch((cause) => {
    const error =
      cause instanceof GroveIndexError
        ? cause
        : new GroveIndexError("unavailable", "Could not start the shared process.", {
            details: { reason: String(cause) },
          });
    send({
      error: { code: error.code, message: error.message, hint: error.hint, details: error.details },
    });
    process.exitCode = 1;
  });
});
