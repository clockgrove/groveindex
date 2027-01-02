import { McpReranker } from "./auto-reranker.ts";
import { access, constants, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Index } from "./contract/index-interface.ts";
import type { SyncRequest } from "./contract/sync.ts";
import { settled } from "./portable.ts";
import { GroveIndexError } from "./errors.ts";
import { FileClient } from "./open-index.ts";
import { defaultStateDir } from "./paths.ts";
import { sharedClient, type SharedOptions } from "./shared.ts";
import { closeIndex, openSurfaceIndex, type SurfaceOptions } from "./surface.ts";

/** Wait between batches without occupying the socket during embedding. */
export class McpFileClient extends FileClient {
  override async sync(request: SyncRequest) {
    const result = await super.sync(request);
    const jobs = result.joining?.map(({ job }) => job) ?? [];
    if ("job" in result) jobs.push(result.job);
    for (const job of jobs) {
      await settled(async () => {
        const status = await this.job(job);
        if (status.blocked) {
          const { code, message, hint } = status.blocked;
          throw new GroveIndexError(code, message, { hint });
        }
        return status;
      });
    }
    // syncSource collects the completed job's counts and any document errors.
    return result;
  }
}

/** The stdio tools and save_public share one opening, including concurrent first calls. */
export async function mcpSession(g: SurfaceOptions, options?: SharedOptions) {
  let reason = options ? undefined : "--no-shared";
  let scratch: string | undefined;
  if (g.server === undefined) {
    // Folder conversion, feeds and web captures need writable state even without a socket.
    const state = g.state ?? defaultStateDir();
    try {
      await mkdir(state, { recursive: true, mode: 0o700 });
      await access(state, constants.W_OK | constants.X_OK);
    } catch (error) {
      reason = String(error);
      scratch = await mkdtemp(join(tmpdir(), "gidx-mcp-"));
    }
  }
  const reranker = new McpReranker();
  let opened: Promise<Index> | undefined;
  async function open() {
    if (options && !reason && g.server === undefined) {
      try {
        return await sharedClient(options, McpFileClient, undefined, true);
      } catch (error) {
        if (!(error instanceof GroveIndexError) || error.code !== "unavailable") throw error;
        reason = String(error.details.reason ?? error.message);
      }
    }
    const index = await openSurfaceIndex(g, { mcpReranker: reranker });
    if (!g.server) void reranker.start(g);
    return index;
  }
  return {
    state: scratch ?? g.state,
    localReason: () => reason,
    index: () =>
      (opened ??= open().catch((error) => {
        opened = undefined;
        throw error;
      })),
    async close() {
      try {
        if (opened) await closeIndex(await opened);
      } finally {
        await reranker.close();
        if (scratch) await rm(scratch, { recursive: true, force: true });
      }
    },
  };
}
