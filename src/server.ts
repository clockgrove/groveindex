/** A GroveIndex server: indexes of the contract behind HTTP, with public health probes. */
import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { Tenant, type TenantOptions } from "./tenant.ts";
import type { BlobSource } from "./blob-source.ts";
import type { CollectionInfo } from "./collections.ts";
import {
  type Index,
  type PutDocument,
  type SyncRequest,
  type SyncView,
  toBase64,
} from "./contract.ts";
import { type ReadOptions, readOptions, withDeadline } from "./deadline.ts";
import { GroveIndexError } from "./errors.ts";
import { modalityOf } from "./indexer.ts";
import { DEFAULT_BODY_LIMIT } from "./push.ts";
import type { ViewKind } from "./source.ts";
import {
  CAPABILITIES_PATH,
  COLLECTIONS_PATH,
  type Capabilities,
  DEFAULT_KEY_VARIABLE,
  type ErrorBody,
  isOperation,
  REQUEST_SCHEMAS,
  type RequestBodies,
  statusFor,
} from "./wire.ts";

export interface ServerOptions extends TenantOptions {
  /** The API key; read from the environment variable `keyVariable` when absent. */
  key?: string;
  keyVariable?: string;
  host?: string;
  /** 0 picks any free port. */
  port?: number;
  /** The largest request body in bytes; 256 MiB when absent. */
  bodyLimit?: number;
}

export interface GroveIndexServer {
  url: string;
  close(): Promise<void>;
}

const digest = (s: string): Buffer => createHash("sha256").update(s).digest();

/** Whether a view is sent as its hash and media type alone, for the blob source to fill in. */
const byteless = (v: SyncView): boolean =>
  v.mediaType !== undefined &&
  v.image === undefined &&
  v.audio === undefined &&
  v.vectors === undefined;

/** The blob a byte-less view's bytes are read as: audio for an audio view, else an image. */
const blobKindOf = (kind: ViewKind | undefined): "image" | "audio" =>
  modalityOf(kind) === "audio" ? "audio" : "image";

async function readView(
  source: BlobSource,
  p: { id: string; view: string; sha256: string },
): Promise<string> {
  const read = await source.read(p.sha256);
  if (!read.found && read.reason === "mismatch") {
    throw new GroveIndexError("hash_mismatch", `The blob source's bytes for ${p.sha256} differ.`, {
      details: { sha256: p.sha256, actual: read.actual, id: p.id, view: p.view },
    });
  }
  if (!read.found) {
    throw new GroveIndexError(
      "hash_unresolvable",
      `The blob source ${read.reason === "missing" ? "lacks" : "refuses"} ${p.sha256}.`,
      {
        hint: "Put the bytes at sha256/<hash> in the blob source, or send the view's bytes.",
        details: { sha256: p.sha256, reason: read.reason, id: p.id, view: p.view },
      },
    );
  }
  return toBase64(read.bytes);
}

async function resolvePut(
  documents: RequestBodies["put"]["documents"],
  source: BlobSource | undefined,
): Promise<PutDocument | PutDocument[]> {
  const resolved: PutDocument[] = [];
  for (const doc of Array.isArray(documents) ? documents : [documents]) {
    if (!("sha256" in doc)) {
      resolved.push(doc);
      continue;
    }
    if (!source) {
      throw new GroveIndexError("invalid_input", "Putting media by hash requires a blob source.");
    }
    const { view, sha256, ...rest } = doc;
    resolved.push({ ...rest, bytes: await readView(source, { id: doc.id, view, sha256 }) });
  }
  return Array.isArray(documents) ? resolved : resolved[0]!;
}

/** The request with each byte-less view's bytes read from the source and checked against its hash. */
async function resolveViews(
  request: SyncRequest,
  index: Index,
  source: BlobSource,
): Promise<SyncRequest> {
  const pending = request.documents.flatMap((d) =>
    (d.content?.views ?? [])
      .filter(byteless)
      .map((v) => ({ id: d.id, view: v.view, sha256: v.sha256, kind: v.kind ?? "image" })),
  );
  if (pending.length === 0) return request;
  const held = new Set<string>();
  for (const kind of ["image", "audio"] as const) {
    const hashes = [
      ...new Set(pending.filter((p) => blobKindOf(p.kind) === kind).map((p) => p.sha256)),
    ];
    if (hashes.length === 0) continue;
    for (const h of (await index.heldViews({ views: hashes, kind })).views)
      held.add(`${kind}\0${h}`);
  }
  const blobs = new Map<string, string>();
  for (const p of pending) {
    const mine = `${blobKindOf(p.kind)}\0${p.sha256}`;
    if (held.has(mine) || blobs.has(p.sha256)) continue;
    blobs.set(p.sha256, await readView(source, p));
  }
  return {
    ...request,
    documents: request.documents.map((d) =>
      d.content === undefined
        ? d
        : {
            ...d,
            content: {
              ...d.content,
              views: d.content.views.map((v) => {
                const bytes = blobs.get(v.sha256);
                if (!byteless(v) || bytes === undefined) return v;
                return blobKindOf(v.kind) === "audio"
                  ? { ...v, audio: bytes }
                  : { ...v, image: bytes };
              }),
            },
          },
    ),
  };
}

const bodyOf = (e: GroveIndexError): ErrorBody => ({
  error: {
    code: e.code,
    message: e.message,
    ...(e.hint !== undefined && { hint: e.hint }),
    details: e.details,
  },
});

export async function startServer(o: ServerOptions): Promise<GroveIndexServer> {
  const variable = o.keyVariable ?? DEFAULT_KEY_VARIABLE;
  const key = o.key ?? process.env[variable];
  if (key === undefined || key === "") {
    throw new GroveIndexError("invalid_input", "The server has no API key.", {
      hint: `Pass \`key\`, or set the environment variable ${variable}.`,
      details: { keyVariable: variable },
    });
  }
  const limit = o.bodyLimit ?? DEFAULT_BODY_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_BODY_LIMIT) {
    throw new GroveIndexError(
      "invalid_input",
      `bodyLimit must be an integer from 1 to ${DEFAULT_BODY_LIMIT} bytes.`,
    );
  }
  const tenant = await Tenant.open(o);
  const expected = digest(key);
  const fail = (code: GroveIndexError["code"], message: string, status: number, details = {}) =>
    Response.json(bodyOf(new GroveIndexError(code, message, { details })), { status });

  const app = new Hono<{ Variables: { tenant: Tenant } }>();
  app.get("/healthz", (c) => c.body(null, 200));
  app.get("/readyz", async (c) => {
    if (tenant.indexes.size === 0) return c.body(null, 503);
    try {
      for (const index of tenant.indexes.values()) {
        if (!(await index.ready?.())) return c.body(null, 503);
      }
      return c.body(null, 200);
    } catch {
      return c.body(null, 503);
    }
  });
  app.use("*", async (c, next) => {
    const given = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!timingSafeEqual(digest(given), expected)) {
      return c.json(
        bodyOf(
          new GroveIndexError("unauthorized", "The API key is missing or wrong.", {
            hint: "Send the key as `Authorization: Bearer <key>`.",
          }),
        ),
        401,
      );
    }
    c.set("tenant", tenant);
    await next();
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: limit,
      onError: () =>
        fail("payload_too_large", `The request body is over the limit of ${limit} bytes.`, 413, {
          limit,
        }),
    }),
  );
  app.on("GET", [CAPABILITIES_PATH, COLLECTIONS_PATH], async (c) => {
    const value = c.req.query("deadlineMs");
    if (value !== undefined && !/^\d+$/.test(value)) {
      return fail("invalid_input", "deadlineMs must be a nonnegative integer.", 400);
    }
    const deadlineMs = value === undefined ? undefined : Number(value);
    return withDeadline({ deadlineMs, signal: c.req.raw.signal }, async () => {
      if (c.req.path === CAPABILITIES_PATH) {
        return c.json({ resolvesHashes: c.var.tenant.blobs !== undefined } satisfies Capabilities);
      }
      // A served collection is counted in its own index's table layout; any other, in the
      // first served index's that lists it.
      const byName = new Map<string, CollectionInfo>();
      for (const [name, index] of c.var.tenant.indexes) {
        for (const info of await index.collections(readOptions())) {
          if (info.name === name || !byName.has(info.name)) byName.set(info.name, info);
        }
      }
      const collections = [...byName.values()].sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
      return c.json({ collections });
    });
  });
  app.post("/v1/indexes/:collection/:op", async (c) => {
    const collection = c.req.param("collection");
    const op = c.req.param("op");
    const tenant = c.var.tenant;
    const index = tenant.indexes.get(collection);
    if (index === undefined) {
      return fail("invalid_input", `No collection "${collection}" is served here.`, 404, {
        collection,
      });
    }
    if (!isOperation(op)) {
      return fail("invalid_input", `Unknown operation "${op}".`, 404, { op });
    }
    const text = await c.req.text();
    let json: unknown;
    try {
      json = text === "" ? {} : JSON.parse(text);
    } catch (e) {
      return fail("invalid_input", "The request body is not valid JSON.", 400, {
        reason: (e as Error).message,
      });
    }
    if (op === "put" && typeof json === "object" && json !== null) {
      const sent = (json as { documents?: unknown }).documents;
      for (const d of Array.isArray(sent) ? sent : [sent]) {
        if (typeof d === "object" && d !== null && "file" in d) {
          return fail(
            "invalid_input",
            "The server reads no path a request names; send the file's bytes or markdown.",
            400,
            { id: (d as { id?: unknown }).id },
          );
        }
      }
    }
    const parsed = REQUEST_SCHEMAS[op].safeParse(json);
    if (!parsed.success) {
      return fail("invalid_input", "The request body is not valid.", 400, {
        issues: parsed.error.issues,
      });
    }
    // Validated above; the schemas mirror the contract's request types.
    const body = parsed.data;
    switch (op) {
      case "sync": {
        const { blobs } = tenant;
        const sync = body as RequestBodies["sync"];
        const request = blobs === undefined ? sync : await resolveViews(sync, index, blobs);
        return c.json(await tenant.queued(() => index.sync(request)));
      }
      case "put": {
        const { documents, client, transcriber } = body as RequestBodies["put"];
        const options = {
          ...(client && { client }),
          ...(transcriber !== undefined && { transcriber }),
        };
        const resolved = await resolvePut(documents, tenant.blobs);
        return c.json(await tenant.queued(() => index.put(resolved, options)));
      }
      case "remove":
        return c.json(
          await tenant.queued(() => index.remove((body as RequestBodies["remove"]).ids)),
        );
    }
    const { deadlineMs } = parsed.data as ReadOptions;
    return withDeadline({ deadlineMs, signal: c.req.raw.signal }, async () => {
      const options = readOptions();
      const request = { ...body, ...options };
      switch (op) {
        case "warm":
          return c.json(await index.warm(options));
        case "describe":
          return c.json(await index.describe(options));
        case "status":
          return c.json(await index.status(request as RequestBodies["status"]));
        case "pending":
          return c.json(await index.pending(request as RequestBodies["pending"]));
        case "held-views":
          return c.json(await index.heldViews(request as RequestBodies["held-views"]));
        case "find":
          return c.json(await index.find(request as RequestBodies["find"]));
        case "example-vector": {
          const { example, space, embedQuery } = body as RequestBodies["example-vector"];
          return c.json({
            vector: await index.exampleVector(example, space, { ...options, embedQuery }),
          });
        }
        case "rank":
          return c.json(await index.rank(request as RequestBodies["rank"]));
      }
    });
  });
  app.all("/mcp", (c) => c.var.tenant.mcp?.(c.req.raw) ?? c.notFound());
  app.notFound(() => fail("invalid_input", "No such route.", 404));
  app.onError((e, c) => {
    if (e instanceof GroveIndexError) {
      return c.json(bodyOf(e), statusFor(e.code) as ContentfulStatusCode);
    }
    return c.json(
      bodyOf(new GroveIndexError("remote_failed", "The server failed to handle the request.")),
      500,
    );
  });

  const host = o.host ?? "127.0.0.1";
  let server: Server;
  try {
    server = serve({ fetch: app.fetch, hostname: host, port: o.port ?? 0 }) as Server;
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
  } catch (error) {
    await tenant.close();
    throw error;
  }
  const { port, address } = server.address() as AddressInfo;
  const shown = address.includes(":") ? `[${address}]` : address;
  return {
    url: `http://${shown}:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err === undefined ? resolve() : reject(err)));
        server.closeAllConnections();
      }).finally(() => tenant.close()),
  };
}
