import type { AdapterContext, StoreAdapter, StoreBackend } from "./blob-store.ts";
import { StoreError } from "./blob-store.ts";

const READ_ONLY = { state: "allowed", learnedBy: "adapter" } as const;

function failure(status: number, url: string): StoreError {
  const details = { status, url };
  if (status === 404 || status === 410) {
    return new StoreError("not_found", "The store has no blob with that hash", { details });
  }
  if (status === 401) {
    return new StoreError(
      "unauthenticated",
      "The store requires credentials this adapter never sends",
      {
        details,
      },
    );
  }
  if (status === 403) {
    return new StoreError("forbidden", "The store refused the read", { details });
  }
  return new StoreError("unavailable", `The store answered ${status}`, { details });
}

/** Reads blobs from `<base>/sha256/<hex>` over HTTPS with no credential; read only. */
export const httpsAdapter: StoreAdapter = {
  scheme: "https",
  open(uri: URL, context: AdapterContext): StoreBackend {
    if (
      uri.username !== "" ||
      uri.password !== "" ||
      uri.href.includes("?") ||
      uri.href.includes("#")
    ) {
      throw new StoreError(
        "invalid_input",
        "An https store URI takes no username, password, query or fragment",
        { details: { uri: `${uri.origin}${uri.pathname}` } },
      );
    }
    let path = uri.pathname;
    while (path.endsWith("/")) path = path.slice(0, -1);
    const base = `${uri.origin}${path}`;

    async function request(method: "GET" | "HEAD", hash: string): Promise<Response> {
      const url = `${base}/sha256/${hash}`;
      let res: Response;
      try {
        res = await context.fetch(url, { method, redirect: "follow", headers: {} });
      } catch (cause) {
        throw new StoreError("unavailable", "The store could not be reached", {
          details: { status: undefined, url },
          cause,
        });
      }
      return res;
    }

    return {
      async describe() {
        return {
          identity: "anonymous",
          auth: "none",
          operations: { get: READ_ONLY, has: READ_ONLY },
        };
      },
      async get(hash) {
        const res = await request("GET", hash);
        if (res.status !== 200) {
          await res.body?.cancel();
          throw failure(res.status, `${base}/sha256/${hash}`);
        }
        return new Uint8Array(await res.arrayBuffer());
      },
      async has(hash) {
        const res = await request("HEAD", hash);
        if (res.status === 200) return true;
        if (res.status === 404 || res.status === 410) return false;
        throw failure(res.status, `${base}/sha256/${hash}`);
      },
    };
  },
};
