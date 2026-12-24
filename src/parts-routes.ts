/** The server's routes for parts: the media of documents, sent ahead of the `sync` that names it. */
import type { Context, Hono } from "hono";
import { GroveIndexError } from "./errors.ts";
import type { Index } from "./contract/index-interface.ts";
import { LocalIndex } from "./local.ts";
import { checkPartName, type Parts } from "./parts.ts";

/** A part of a collection: HEAD asks whether the server holds it, PUT sends its bytes. */
export const PARTS_ROUTE = "/v1/collections/:collection/parts/:part";

/** Where an index keeps parts, and the most bytes one may have; undefined when it keeps none. */
export async function partsOf(
  index: Index | undefined,
): Promise<{ parts: Parts; partLimit: number } | undefined> {
  if (!(index instanceof LocalIndex) || !index.durable) return undefined;
  const queue = await index.queue();
  return "parts" in queue ? { parts: queue.parts, partLimit: queue.partLimit } : undefined;
}

// biome-ignore lint/suspicious/noExplicitAny: the server's own variables are its business.
type Asked = Context<any>;

/**
 * Adds the routes. `permitted` says whether the request's key may write the collection, and
 * `mistaken` answers a failure that is the caller's own with 400.
 */
export function partRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: as above.
  app: Hono<any>,
  permitted: (c: Asked, collection: string) => boolean,
  forbidden: () => Response,
  mistaken: (c: Asked, error: GroveIndexError) => Response,
): void {
  const indexOf = (c: Asked): Index | undefined =>
    (c.var.tenant as { indexes: Map<string, Index> }).indexes.get(c.req.param("collection")!);
  const none = () =>
    new GroveIndexError("not_found", "This collection takes no parts.", {
      hint: "Only an index kept in a folder does.",
    });
  // Whoever may not write a collection learns nothing of it here, not even whether it exists.
  app.use(PARTS_ROUTE, async (c, next) => {
    if (!permitted(c, c.req.param("collection"))) return forbidden();
    await next();
  });
  app.on(["HEAD", "GET"], PARTS_ROUTE, async (c: Asked) => {
    const name = c.req.param("part")!;
    checkPartName(name);
    const held = await partsOf(indexOf(c));
    if (!held) throw none();
    const bytes = await held.parts.held(name);
    if (bytes === undefined) throw new GroveIndexError("not_found", "No such part.");
    return c.req.method === "HEAD"
      ? c.body(null, 200, { "X-Part-Bytes": String(bytes) })
      : c.json({ part: name, bytes });
  });
  app.put(PARTS_ROUTE, async (c: Asked) => {
    const name = c.req.param("part")!;
    checkPartName(name);
    const held = await partsOf(indexOf(c));
    if (!held) throw none();
    const { body } = c.req.raw;
    if (!body) throw new GroveIndexError("invalid_input", "A part has at least one byte.");
    const length = Number(c.req.header("content-length"));
    try {
      const taken = await held.parts.take(
        body as unknown as AsyncIterable<Uint8Array>,
        held.partLimit,
        name,
        Number.isSafeInteger(length) && length > 0
          ? Math.min(length, held.partLimit)
          : held.partLimit,
      );
      return c.json(taken);
    } catch (error) {
      // The sender named the part and sent other bytes: no stored bytes are wrong.
      if (error instanceof GroveIndexError && error.code === "hash_mismatch")
        return mistaken(c, error);
      throw error;
    }
  });
}
