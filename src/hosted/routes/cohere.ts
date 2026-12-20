import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import { HttpStatusError, type RouteFactory } from "../route.ts";

function imageMime(bytes: Uint8Array): string {
  const at = (i: number) => bytes[i];
  if (at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47) return "image/png";
  if (at(0) === 0xff && at(1) === 0xd8) return "image/jpeg";
  if (at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46) return "image/gif";
  if (at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57) {
    return "image/webp";
  }
  throw new GroveIndexError("invalid_input", "image must be png, jpeg, webp or gif");
}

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
