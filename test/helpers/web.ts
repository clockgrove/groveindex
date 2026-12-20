import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface ServedPage {
  html: string;
  etag?: string;
  lastModified?: string;
  status?: number;
  /** The sitemap's lastmod for this page, when set. */
  lastmod?: string;
}

export interface WebRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

export interface WebFixture {
  url(path: string): string;
  close(): Promise<void>;
  pages: Record<string, ServedPage>;
  requests: WebRequest[];
  /** robots.txt text, served when set; `status` answers robots.txt with that status instead. */
  robots: { text?: string; status?: number };
  /** Serve /sitemap.xml listing every page with its lastmod. */
  sitemap: { on: boolean };
}

/** A local HTTP server whose pages can change between runs. */
export async function serveWeb(pages: Record<string, ServedPage> = {}): Promise<WebFixture> {
  const requests: WebRequest[] = [];
  const robots: { text?: string; status?: number } = {};
  const sitemap = { on: false };
  let base = "";
  const server = createServer((req, res) => {
    const path = (req.url ?? "/").split("?")[0] ?? "/";
    requests.push({ method: req.method ?? "GET", path, headers: req.headers });
    if (path === "/robots.txt") {
      if (robots.status !== undefined) {
        res.writeHead(robots.status).end();
      } else if (robots.text === undefined) {
        res.writeHead(404).end();
      } else {
        res.writeHead(200, { "content-type": "text/plain" }).end(robots.text);
      }
      return;
    }
    if (path === "/sitemap.xml" && sitemap.on) {
      const entries = Object.entries(fixture.pages)
        .map(
          ([p, page]) =>
            `<url><loc>${base}${p}</loc>${page.lastmod ? `<lastmod>${page.lastmod}</lastmod>` : ""}</url>`,
        )
        .join("");
      res
        .writeHead(200, { "content-type": "application/xml" })
        .end(
          `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${entries}</urlset>`,
        );
      return;
    }
    const page = fixture.pages[path];
    if (page === undefined) {
      res.writeHead(404).end("not found");
      return;
    }
    if (page.etag !== undefined && req.headers["if-none-match"] === page.etag) {
      res.writeHead(304, { etag: page.etag }).end();
      return;
    }
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
    if (page.etag !== undefined) headers.etag = page.etag;
    if (page.lastModified !== undefined) headers["last-modified"] = page.lastModified;
    res.writeHead(page.status ?? 200, headers).end(page.html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fixture: WebFixture = {
    url: (path) => `${base}${path}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    pages,
    requests,
    robots,
    sitemap,
  };
  return fixture;
}
