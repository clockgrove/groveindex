import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import { imageMime } from "../media.ts";
import { HttpStatusError, type RouteFactory } from "../route.ts";

/** Cohere's SDK error carries the raw response's headers; a route hands them over as a status error. */
export function sdkStatusError(err: unknown): unknown {
  const e = err as { statusCode?: number; rawResponse?: { headers?: Headers }; message?: string };
  if (typeof e?.statusCode !== "number") return err;
  return new HttpStatusError(e.statusCode, e.rawResponse?.headers ?? {}, e.message);
}

export const cohere: RouteFactory = (ctx) => {
  const info = catalogModel("cohere", ctx.vendor, ctx.model);
  const resizable = (info?.allowedDims.length ?? 0) > 1;
  const client = (async () => {
    const { CohereClientV2 } = await import("cohere-ai");
    return new CohereClientV2({
      token: ctx.key,
      baseUrl: ctx.baseURL,
      fetch: ctx.fetch,
    });
  })();
  return {
    async embed(kind, items) {
      if (kind !== "text" && kind !== "image") {
        throw new GroveIndexError("invalid_input", `cohere does not embed ${kind}`);
      }
      const common = {
        model: ctx.model,
        embeddingTypes: ["float" as const],
        ...(resizable ? { outputDimension: ctx.dimension } : {}),
      };
      try {
        const c = await client;
        const res =
          kind === "text"
            ? await c.embed({ ...common, inputType: "search_document", texts: items as string[] })
            : await c.embed({
                ...common,
                inputType: "image",
                images: (items as Uint8Array[]).map(
                  (b) => `data:${imageMime(b)};base64,${Buffer.from(b).toString("base64")}`,
                ),
              });
        const vectors = res.embeddings.float;
        if (!vectors)
          throw new GroveIndexError("invalid_input", "cohere returned no float vectors");
        return vectors;
      } catch (err) {
        throw sdkStatusError(err);
      }
    },
  };
};
