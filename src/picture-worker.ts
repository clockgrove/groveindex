import { Console } from "node:console";
import { readFileSync } from "node:fs";
import { scaledPicture } from "./picture.ts";

// Only the answer goes to standard output.
globalThis.console = new Console(process.stderr, process.stderr);

const fit = JSON.parse(readFileSync(0, "utf8"));
const answer = await scaledPicture(readFileSync("/input.mp4"), fit).then(
  ({ data, ...size }) => ({ ...size, data: Buffer.from(data).toString("base64") }),
  (error: Error) => ({ error: error.message }),
);
process.stdout.write(JSON.stringify(answer));
