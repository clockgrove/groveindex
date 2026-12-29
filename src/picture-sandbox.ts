import type { Fit, Scaled } from "./picture.ts";
import {
  documentTimeout,
  inServer,
  neverStarted,
  nodeRuntime,
  nodeWorker,
  runSandbox,
} from "./sandbox.ts";

/** Loaded for the first picture: an image for text alone lacks its decoder. */
const here = async (bytes: Uint8Array, fit: Fit) =>
  (await import("./picture.ts")).scaledPicture(bytes, fit);

let runtime: ReturnType<typeof nodeRuntime> | undefined;

/**
 * `scaledPicture` for a server: each picture is decoded in a parser sandbox of its own, so a large
 * one holds up nothing else. Where no sandbox can start, it is decoded here.
 */
export async function pictureAside(bytes: Uint8Array, fit: Fit): Promise<Scaled> {
  if (!inServer()) return here(bytes, fit);
  runtime ??= nodeRuntime(["picture-worker", "picture", "flatten"], ["sharp", "pngjs"]);
  let ran: Awaited<ReturnType<typeof runSandbox>>;
  try {
    ran = await runSandbox(process.execPath, nodeWorker("picture-worker"), {
      input: bytes,
      stdin: Buffer.from(JSON.stringify(fit)),
      timeoutMs: documentTimeout(),
      runtime,
      // libvips would else put a picture over 100 MB in the sandbox's small /tmp.
      env: { ...nodeWorker.env, VIPS_DISC_THRESHOLD: "8g" },
      // The caller decodes one at a time.
      now: true,
    });
  } catch (error) {
    if (!neverStarted(error)) throw error;
    return here(bytes, fit);
  }
  if (ran.code !== 0) throw new Error(ran.stderr);
  const answer = JSON.parse(Buffer.from(ran.stdout).toString()) as
    | { error: string }
    | { width: number; height: number; data: string };
  if ("error" in answer) throw new Error(answer.error);
  return { ...answer, data: Buffer.from(answer.data, "base64") };
}
