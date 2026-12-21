import dns from "node:dns";
import type { IncomingMessage } from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type { BlobSource } from "./blob-source.ts";
import { GroveIndexError } from "./errors.ts";
import { isPublicAddress } from "./formats.ts";
import { sha256Hex } from "./source.ts";

export type IngestSource = { sha256: string } | { url: string };

const MAX_BYTES = 64 * 1024 * 1024;
const TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 5;

function refused() {
  return new GroveIndexError(
    "invalid_input",
    "Ingest requires a public HTTPS URL without credentials.",
  );
}

// Validate inside the socket's lookup so there is no second resolution between check and use.
const pinnedLookup: LookupFunction = (host, options, callback) => {
  dns.lookup(host, { all: true }, (error, answers) => {
    if (error) return callback(error, "");
    const first = answers[0];
    if (!first || answers.some(({ address }) => !isPublicAddress(address))) {
      return callback(refused(), "");
    }
    if (options.all) return callback(null, [first]);
    callback(null, first.address, first.family);
  });
};

function request(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // Node bypasses lookup for IP literals.
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (isIP(host) && !isPublicAddress(host))
  ) {
    throw refused();
  }
  return new Promise((resolve, reject) => {
    https.get(url, { agent: false, lookup: pinnedLookup, signal }, resolve).on("error", reject);
  });
}

function checkSize(size: number, limit: number) {
  if (size > limit)
    throw new GroveIndexError("payload_too_large", "Ingest source exceeds the byte limit.", {
      details: { maxBytes: limit },
    });
}

async function download(input: string, maxBytes: number, signal: AbortSignal) {
  let url = URL.parse(input);
  for (let hop = 0; ; hop++) {
    if (!url) throw refused();
    signal.throwIfAborted();
    const response = await request(url, signal);
    try {
      const status = response.statusCode;
      if (status && [301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        if (hop >= MAX_REDIRECTS)
          throw new GroveIndexError("download_failed", "Too many ingest redirects.");
        url = URL.parse(response.headers.location, url.href);
        continue;
      }
      if (status !== 200)
        throw new GroveIndexError("download_failed", "Ingest download failed.", {
          details: { status },
        });
      checkSize(Number(response.headers["content-length"]), maxBytes);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        checkSize(size, maxBytes);
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size);
    } finally {
      response.destroy();
    }
  }
}

export async function resolveIngestSource(
  source: IngestSource,
  blobs?: BlobSource,
  limits: { maxBytes?: number; timeoutMs?: number } = {},
): Promise<{ sha256: string; bytes: Uint8Array }> {
  const { maxBytes = MAX_BYTES, timeoutMs = TIMEOUT_MS } = limits;
  if (
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1 ||
    maxBytes > MAX_BYTES ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > TIMEOUT_MS
  ) {
    throw new GroveIndexError("invalid_input", "Invalid ingest download limits.");
  }
  if ("sha256" in source) {
    if (!blobs)
      throw new GroveIndexError("invalid_input", "Ingest by hash requires a blob source.");
    const { sha256 } = source;
    const read = await blobs.read(sha256);
    if (!read.found) {
      if (read.reason === "mismatch")
        throw new GroveIndexError("hash_mismatch", "Ingest blob hash differs.", {
          details: { sha256, actual: read.actual },
        });
      throw new GroveIndexError("hash_unresolvable", "Ingest blob unavailable.", {
        details: { sha256, reason: read.reason },
      });
    }
    checkSize(read.bytes.length, maxBytes);
    return { sha256, bytes: read.bytes };
  }
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const bytes = await download(source.url, maxBytes, signal);
    return { sha256: sha256Hex(bytes), bytes };
  } catch (error) {
    if (error instanceof GroveIndexError) throw error;
    // Transport errors can include signed URLs.
    throw new GroveIndexError(
      "download_failed",
      signal.aborted ? "Ingest download timed out." : "Ingest download failed.",
    );
  }
}
