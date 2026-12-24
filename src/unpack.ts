import { createReadStream } from "node:fs";
import { Unzip, UnzipInflate } from "fflate";
import { GroveIndexError } from "./errors.ts";

async function* zipFile(archive: string, entry: string): AsyncGenerator<Uint8Array> {
  const ready: Uint8Array[] = [];
  let found = false;
  const unzip = new Unzip((file) => {
    if (file.name !== entry) return;
    found = true;
    file.ondata = (error, chunk) => {
      if (error) throw error;
      ready.push(chunk);
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for await (const chunk of createReadStream(archive)) {
    unzip.push(chunk as Buffer);
    yield* ready.splice(0);
  }
  if (!found) throw missing(archive, entry);
}

const BLOCK = 512;

async function* tarXzFile(archive: string, entry: string): AsyncGenerator<Uint8Array> {
  const { createDecompressStream } = await import("@napi-rs/lzma/xz");
  const source = createReadStream(archive);
  const tar = createDecompressStream();
  source.on("error", (error) => tar.destroy(error)).pipe(tar);
  let held: Buffer = Buffer.alloc(0);
  let wanted = false;
  let left = 0; // bytes of the current file, then of its padding
  let padding = 0;
  for await (const chunk of tar as AsyncIterable<Uint8Array>) {
    held = Buffer.concat([held, chunk]);
    while (held.length > 0) {
      if (left > 0) {
        const part = held.subarray(0, left);
        left -= part.length;
        held = held.subarray(part.length);
        if (wanted) yield part;
        if (left > 0) break;
        if (wanted) return;
        continue;
      }
      if (held.length < padding + BLOCK) break;
      const header = held.subarray(padding, padding + BLOCK);
      held = held.subarray(padding + BLOCK);
      const text = (from: number, to: number) =>
        header.subarray(from, to).toString("utf8").split("\0", 1)[0]!.trim();
      wanted = text(0, 100) === entry;
      left = Number.parseInt(text(124, 136) || "0", 8);
      padding = (BLOCK - (left % BLOCK)) % BLOCK;
    }
  }
  throw missing(archive, entry);
}

const missing = (archive: string, entry: string) =>
  new GroveIndexError("decode_failed", `The archive "${archive}" has no complete "${entry}".`);

/** The bytes of one file in a `.zip` or `.tar.xz` archive. */
export const unpackFile = (archive: string, entry: string): AsyncGenerator<Uint8Array> =>
  (archive.endsWith(".zip") ? zipFile : tarXzFile)(archive, entry);
