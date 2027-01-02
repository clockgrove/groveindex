import { convert, ConvertError } from "@clockgrove/groveconvert";
import type { OcrInput, OcrReply } from "./ocr.ts";

process.on("message", async ({ bytes, name, hints, converter }: OcrInput) => {
  let reply: OcrReply;
  try {
    reply = {
      result: await convert(bytes, {
        name,
        assets: true,
        ...(converter && { converter }),
        ...(hints && { hints }),
      }),
    };
  } catch (error) {
    const { code, message, details } =
      error instanceof ConvertError
        ? error
        : new ConvertError(
            "convert_failed",
            error instanceof Error ? error.message : String(error),
          );
    reply = { error: { code, message, details } };
  }
  process.send!(reply);
});
