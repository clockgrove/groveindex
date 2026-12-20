import { GroveIndexError } from "../../errors.ts";
import { catalogModel } from "../catalog.ts";
import type { RouteFactory } from "../route.ts";
import { sdkStatusError } from "./cohere.ts";

function imageMime(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "image/gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return "image/webp";
  throw new GroveIndexError("invalid_input", "image must be png, jpeg, webp or gif");
}

export const voyage: RouteFactory = (ctx) => {
  const info = catalogModel("voyage", ctx.vendor, ctx.model);
  const multimodal = info?.inputs.includes("image") ?? false;
  const resizable = (info?.allowedDims.length ?? 0) > 1;
  const client = (async () => {
    const { VoyageAIClient } = await import("voyageai");
    return new VoyageAIClient({
      apiKey: ctx.key,
      baseUrl: ctx.baseURL,
      fetch: ctx.fetch,
    });
  })();
  return {
    async embed(kind, items) {
      if (kind !== "text" && !(kind === "image" && multimodal)) {
        throw new GroveIndexError("invalid_input", `${ctx.model} does not embed ${kind}`);
      }
      try {
        const c = await client;
        const rows = multimodal
          ? (
              await c.multimodalEmbed({
                model: ctx.model,
                inputs: items.map((item) => ({
                  content:
                    kind === "text"
                      ? [{ type: "text", text: item as string }]
                      : [
                          {
                            type: "image_base64",
                            imageBase64: `data:${imageMime(item as Uint8Array)};base64,${Buffer.from(item as Uint8Array).toString("base64")}`,
                          },
                        ],
                })),
                inputType: "document",
              })
            ).data
          : (
              await c.embed({
                model: ctx.model,
                input: items as string[],
                inputType: "document",
                ...(resizable ? { outputDimension: ctx.dimension } : {}),
              })
            ).data;
        return (rows ?? []).map((r) => r.embedding ?? []);
      } catch (err) {
        throw sdkStatusError(err);
      }
    },
  };
};
