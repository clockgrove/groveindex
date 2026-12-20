import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  method: string;
  /** pathname + search */
  path: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  start: number;
  end: number;
}

type Body = string | Uint8Array;

export interface Route {
  method?: string;
  /** Matched against the pathname. */
  path: string;
  status?: number;
  contentType?: string;
  /** A string body, in which every "{{base}}" is replaced by the server's base URL; or bytes, sent as they are. */
  body: Body | ((req: RecordedRequest) => Body);
  delayMs?: number;
}

export interface PublicServer {
  base: string;
  requests: RecordedRequest[];
  /** Highest number of requests in flight at once among paths starting with `prefix`. */
  maxInFlight(prefix: string): number;
  close(): Promise<void>;
}

/** Reads a file under test/fixtures/public/. */
export const fixture = (path: string): string =>
  readFileSync(new URL(`../fixtures/public/${path}`, import.meta.url), "utf8");

/** A recording HTTP server on 127.0.0.1 that answers from `routes`. */
export async function startPublicServer(routes: Route[]): Promise<PublicServer> {
  const requests: RecordedRequest[] = [];
  let base = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://local");
      const record: RecordedRequest = {
        method: req.method ?? "GET",
        path: url.pathname + url.search,
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
        start: performance.now(),
        end: Number.POSITIVE_INFINITY,
      };
      requests.push(record);
      const route = routes.find(
        (r) => r.path === url.pathname && (r.method === undefined || r.method === req.method),
      );
      const finish = (status: number, type: string, body: Body) => {
        res.writeHead(status, { "content-type": type });
        res.end(body, () => {
          record.end = performance.now();
        });
      };
      if (!route) return finish(404, "text/plain", "not found");
      const raw = typeof route.body === "function" ? route.body(record) : route.body;
      const body = typeof raw === "string" ? raw.replaceAll("{{base}}", base) : raw;
      const send = () => finish(route.status ?? 200, route.contentType ?? "application/json", body);
      if (route.delayMs) setTimeout(send, route.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    requests,
    maxInFlight(prefix) {
      const events: [number, number][] = [];
      for (const r of requests) {
        if (!r.path.startsWith(prefix)) continue;
        events.push([r.start, 1], [r.end, -1]);
      }
      events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
      let now = 0;
      let max = 0;
      for (const [, d] of events) {
        now += d;
        max = Math.max(max, now);
      }
      return max;
    },
    close() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
