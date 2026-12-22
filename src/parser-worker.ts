import { readFileSync } from "node:fs";
import { ConvertError } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import { run } from "./parser-work.ts";

try {
  const value = await run(
    JSON.parse(readFileSync(0, "utf8")),
    new Uint8Array(readFileSync("/input.mp4")),
  );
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
