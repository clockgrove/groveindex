import { readFileSync } from "node:fs";
import { convert, ConvertError, estimate, detectMediaType } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { convert as readText } from "./canonical.ts";
import type { Request } from "./parser.ts";

async function run(request: Request) {
  const bytes = new Uint8Array(readFileSync("/input.mp4"));
  const { name } = request;
  if (request.op === "detect") return detectMediaType(bytes, name);
  if (request.op === "text") return readText(name, bytes, request.mediaType);
  const options = { name, converter: request.converter };
  if (request.op === "estimate") return estimate(bytes, options);
  const { document, assets } = await convert(bytes, { ...options, assets: true });
  return {
    document,
    assets: Array.from(assets, ([hash, data]) => [hash, Buffer.from(data).toString("base64")]),
  };
}

try {
  const value = await run(JSON.parse(readFileSync(0, "utf8")));
  process.stdout.write(JSON.stringify({ value }));
} catch (e) {
  if (!(e instanceof ConvertError || e instanceof GroveIndexError)) throw e;
  process.stdout.write(
    JSON.stringify({
      error: {
        kind: e instanceof ConvertError ? "convert" : "index",
        code: e.code,
        message: e.message,
        details: e.details,
      },
    }),
  );
}
