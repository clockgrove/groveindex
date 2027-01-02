import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { GTE_RERANKER_MANIFEST, providerManifest } from "./model-manifest.ts";
import { exists, installManifest, type SetupOptions } from "./setup.ts";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { LocalIndex } from "./local.ts";
import type { SurfaceOptions } from "./surface.ts";
import { defaultModelsDir } from "./paths.ts";
import { selectedProvider } from "./device.ts";
import { rerankerOf, type Reranker } from "./rerank.ts";
import type { IndexStatus } from "./contract/status.ts";
import { LOCAL_RERANK_SETTINGS } from "./text-model.ts";

const manifest = providerManifest(GTE_RERANKER_MANIFEST, "cuda");
const disabled = (dir: string) => join(dir, ".no-rerank");

export async function setupAutoReranker(
  options: SetupOptions,
  choice: boolean | "remembered",
  cuda: boolean,
) {
  const path = disabled(options.modelsDir);
  if (choice !== "remembered") await rm(record(options.modelsDir), { force: true });
  if (choice === false) {
    await mkdir(options.modelsDir, { recursive: true });
    await writeFile(path, "");
    return;
  }
  if (choice === true) await rm(path, { force: true });
  if (!cuda || (await exists(path))) return;
  options.onProgress?.(`${manifest.id}: 16-bit weights, 300 MB`);
  try {
    await installManifest(options, manifest);
  } catch (error) {
    return {
      id: manifest.id,
      warning: `${manifest.id}: optional install failed (${error instanceof Error ? error.message : error}). Run gidx setup to retry.`,
    };
  }
  return { id: manifest.id, bytes: manifest.files.reduce((sum, f) => sum + f.bytes, 0) };
}

type Status = NonNullable<IndexStatus["reranker"]>;
const none = (reason: string): Status => ({ name: "none", reason });
const failedReason = "CUDA load or inference failed (check free card memory)";
const record = (dir: string) => join(dir, ".mcp-reranker");

/** An absent choice requests an automatic CUDA trial. */
export async function mcpChoice(o: SurfaceOptions): Promise<Status | undefined> {
  if (o.reranker === "none") return none("--reranker none");
  if (o.rerankWith || o.reranker)
    return { name: o.rerankWith?.hosted?.id ?? o.reranker ?? "custom" };
  if (
    o.server ||
    (o.embedder !== undefined && o.embedder !== "siglip2") ||
    o.spaces?.length ||
    o.textEndpoint
  )
    return none("requires default local models");
  const dir = o.models ?? defaultModelsDir();
  if (await exists(disabled(dir))) return none("setup --no-rerank");
  if (selectedProvider() !== "cuda") return none("CUDA not selected");
  if (
    !(await Promise.all(manifest.files.map((f) => exists(join(dir, manifest.id, f.path))))).every(
      Boolean,
    )
  )
    return none(`${manifest.id} FP16 not installed`);
}

export async function lastMcpReranker(o: SurfaceOptions): Promise<Status> {
  const dir = o.models ?? defaultModelsDir();
  const choice = await mcpChoice(o);
  if (choice) return choice;
  try {
    const { name, reason } = JSON.parse(await readFile(record(dir), "utf8"));
    if (name === manifest.id && reason === undefined) return { name };
    if (name === "none" && (reason === "loading" || reason === failedReason))
      return { name, reason };
  } catch {
    /* No observation yet or a read-only models folder. */
  }
  return none("MCP has not tried CUDA yet");
}

export type GteRequest = { id: number; query: string; texts: string[] };
type Reply = { id: number; scores: number[] } | "ready";

// Native session creation can block the Node thread. Isolate it and release the
// whole CUDA context on failure, even when several searches are in flight.
function startGte(dir: string, failed: () => void) {
  const child = fork(
    new URL("./gte-process" + extname(import.meta.filename), import.meta.url),
    [dir],
    {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, GROVEINDEX_DEVICE: "auto" },
    },
  );
  const ready = Promise.withResolvers<Reranker>();
  const requests = new Map<number, ReturnType<typeof Promise.withResolvers<number[]>>>();
  let next = 0;
  let stopped = false;
  function close() {
    if (stopped) return;
    stopped = true;
    child.kill();
    const error = Error("CUDA reranker stopped");
    ready.reject(error);
    for (const request of requests.values()) request.reject(error);
    requests.clear();
  }
  function fail() {
    if (!stopped) failed();
    close();
  }
  child.on("error", fail).once("exit", fail).once("disconnect", fail);
  child.on("message", (reply: Reply) => {
    if (reply === "ready") {
      ready.resolve(
        rerankerOf(async (query, texts) => {
          if (stopped) throw Error("CUDA reranker stopped");
          const id = ++next;
          const request = Promise.withResolvers<number[]>();
          requests.set(id, request);
          child.send({ id, query, texts } satisfies GteRequest, (error) => {
            if (error) fail();
          });
          return request.promise;
        }, LOCAL_RERANK_SETTINGS),
      );
    } else {
      requests.get(reply.id)?.resolve(reply.scores);
      requests.delete(reply.id);
    }
  });
  return { ready: ready.promise, close };
}

export class McpReranker {
  status = none("loading");
  private current?: Reranker;
  private worker?: ReturnType<typeof startGte>;
  private closed = false;
  private writing = Promise.resolve();

  // A numeric cursor continues fusion order even if the child has since loaded.
  // For a scored page preserve the relative scores (including ties) of at most
  // 10 × 3 passages. Blending uses only their order. No index or query state is kept.
  page(cursor?: string) {
    if (cursor !== undefined) {
      if (!this.worker) return { cursor };
      const match = /^(\d+)~([0-9a-t]{1,30})$/.exec(cursor);
      if (!match) return { cursor };
      const scores = Array.from(match[2]!, (digit) => Number.parseInt(digit, 36));
      return {
        cursor: match[1]!,
        model: rerankerOf(async () => scores, LOCAL_RERANK_SETTINGS),
        suffix: () => "~" + match[2],
      };
    }
    const model = this.current;
    if (!model) return { cursor };
    let order = "";
    return {
      cursor,
      model: rerankerOf(async (query, texts) => {
        const scores = await model(query, texts);
        const sorted = scores.toSorted((a, b) => a - b);
        order = "~" + scores.map((score) => sorted.indexOf(score).toString(36)).join("");
        return scores;
      }, model),
      suffix: () => order,
    };
  }

  async start(o: SurfaceOptions, index: Pick<LocalIndex, "warm" | "warmMedia">, launch = startGte) {
    const dir = o.models ?? defaultModelsDir();
    const report = (status: Status) => {
      if (this.closed) return;
      this.status = status;
      this.writing = this.writing.then(async () => {
        const path = record(dir);
        const temp = path + "." + randomUUID();
        try {
          await mkdir(dir, { recursive: true });
          await writeFile(temp, JSON.stringify(status));
          await rename(temp, path);
        } catch {
          await rm(temp, { force: true }).catch(() => {});
        }
      });
    };
    let stopped = false;
    const failed = () => {
      if (stopped) return;
      stopped = true;
      this.current = undefined;
      report(none(failedReason));
    };
    try {
      const choice = await mcpChoice(o);
      if (this.closed) return;
      if (choice) {
        this.status = choice;
        return;
      }
      report(this.status);
      // Give the lazy encoders first use of the card, including in private sessions.
      await index.warm();
      if (this.closed) return;
      await index.warmMedia();
      if (this.closed) return;
      this.worker = launch(dir, failed);
      const model = await this.worker.ready;
      if (!this.closed && !stopped) {
        this.current = model;
        report({ name: manifest.id });
      }
    } catch {
      failed();
    }
  }

  close() {
    this.closed = true;
    this.worker?.close();
    return this.writing;
  }
}
