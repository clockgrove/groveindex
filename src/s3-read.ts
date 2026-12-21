import { GetObjectCommand } from "@aws-sdk/client-s3";
import type { s3Root } from "./lease.ts";

export async function readS3Object(root: ReturnType<typeof s3Root>, key: string, limit: number) {
  const { client, target } = root;
  const abortSignal = AbortSignal.timeout(5_000);
  const { Body, ETag, ContentLength } = await client.send(new GetObjectCommand(target(key)), {
    abortSignal,
  });
  if (!Body || !("destroy" in Body)) throw new Error("Missing S3 object body");
  if (!ETag || ContentLength === undefined || ContentLength > limit || abortSignal.aborted) {
    Body.destroy();
    throw new Error("Invalid S3 object");
  }
  const abort = () => Body.destroy(abortSignal.reason);
  abortSignal.addEventListener("abort", abort, { once: true });
  try {
    const bytes = Buffer.from(await Body.transformToByteArray());
    abortSignal.throwIfAborted();
    if (bytes.length !== ContentLength) throw new Error("Incomplete S3 object");
    return { bytes, ETag };
  } finally {
    abortSignal.removeEventListener("abort", abort);
  }
}
