import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { ConvertError } from "@clockgrove/groveconvert";
import { GroveIndexError } from "./errors.ts";
import type { Request } from "./parser.ts";
import { run } from "./parser-work.ts";

// Only answers go to standard output.
globalThis.console = new Console(process.stderr, process.stderr);

async function reply(request: Request, bytes: Uint8Array): Promise<string> {
  try {
    return JSON.stringify({ value: await run(request, bytes) });
  } catch (e) {
    if (!(e instanceof ConvertError || e instanceof GroveIndexError)) throw e;
    return JSON.stringify({
      error: {
        kind: e instanceof ConvertError ? "convert" : "index",
        code: e.code,
        message: e.message,
        details: e.details,
      },
    });
  }
}

if (process.argv[2] === "texts") {
  for await (const line of createInterface({ input: process.stdin })) {
    const [id, question] = line.split(" ") as [string, string];
    const { request, text } = JSON.parse(Buffer.from(question, "base64").toString("utf8"));
    process.stdout.write(
      `${id} ${await reply(request, Buffer.from(text, request.op === "text" ? "base64" : "utf8"))}\n`,
    );
  }
} else {
  const request = JSON.parse(readFileSync(0, "utf8"));
  process.stdout.write(await reply(request, new Uint8Array(readFileSync("/input.mp4"))));
}
