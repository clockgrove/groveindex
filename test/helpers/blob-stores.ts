import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  type CredentialAnswer,
  fileAdapter,
  type StoreAdapter,
  withStoreFaults,
} from "@clockgrove/grovestore";
import { tempDir } from "./fixture.ts";

/**
 * A stand-in for the built-in s3 adapter over a folder holding `sha256/<hex>`: it records the URI
 * and credential it was opened with and every hash read, and answers `forbidden` for `refused`.
 */
export async function stubS3(
  files: Record<string, Uint8Array>,
  refused: string,
  dirs: string[],
): Promise<{
  adapter: StoreAdapter;
  uris: string[];
  credentials: (CredentialAnswer | undefined)[];
  gets: string[];
}> {
  const root = await tempDir("s3-stub-");
  dirs.push(root);
  await mkdir(join(root, "sha256"));
  for (const [name, bytes] of Object.entries(files)) {
    await writeFile(join(root, "sha256", name), bytes);
  }
  const uris: string[] = [];
  const credentials: (CredentialAnswer | undefined)[] = [];
  const gets: string[] = [];
  const inner: StoreAdapter = {
    scheme: "s3",
    async open(uri, context) {
      uris.push(uri.href);
      credentials.push(await context.credential({ accepts: ["key"], operations: ["get"] }));
      return fileAdapter.open(pathToFileURL(root), context);
    },
  };
  const adapter = withStoreFaults(inner, (call) => {
    if (call.operation !== "get") return undefined;
    gets.push(call.hash as string);
    return call.hash === refused ? "forbidden" : undefined;
  });
  return { adapter, uris, credentials, gets };
}
