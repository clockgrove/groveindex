/**
 * Passes a request that only the writer of an index can answer on to it, with the caller's own
 * credential, from a server that stands by. The writer checks the credential itself.
 */
import { type IncomingMessage, request as plain } from "node:http";
import { request as secure } from "node:https";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { GroveIndexError } from "./errors.ts";

/** Says that a request was passed on once, so that two servers never pass one back and forth. */
const PASSED = "x-groveindex-passed";
/** How long the writer may take to accept a connection. */
const CONNECT_MS = 5_000;
const RETRY_MS = 1_000;

/** Headers of one connection, which the next one has its own of. */
const HOP = new Set([
  "connection",
  "expect",
  "host",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const noWriter = (
  cause?: unknown,
  hint = "Send it again: a server that is lost is replaced within a minute.",
) =>
  new GroveIndexError(
    "store_locked",
    "This server stands by, and the server that writes the index cannot be reached from here.",
    {
      hint: `Nothing was done. ${hint}`,
      details: { retryAfterMs: RETRY_MS },
      cause,
    },
  );

/** An address of a server of the index, as the flag gives it. */
export function serverUrl(given: string, flag: "--own-url" | "--peer"): string {
  const url = URL.canParse(given) ? new URL(given) : undefined;
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search)
    throw new GroveIndexError("invalid_input", `${flag} needs an http or https address.`, {
      hint: `Give the address ${flag === "--peer" ? "of the other server" : "the other server reaches this one at"}, such as https://a.example.com.`,
    });
  return url.href.replace(/\/$/, "");
}

/** `writer` is what the bucket says. The request, with its credential, goes only to one of `peers`. */
export async function passOn(
  given: Request,
  writer: string | undefined,
  peers: string[],
): Promise<Response> {
  if (!writer || given.headers.has(PASSED)) throw noWriter();
  if (!peers.includes(writer))
    throw noWriter(
      undefined,
      "Send it to the server that writes the index, or start this one with that server's --own-url as --peer.",
    );
  const { pathname, search } = new URL(given.url);
  const url = new URL(`${writer}${pathname}${search}`);
  const headers = Object.fromEntries([...given.headers].filter(([name]) => !HOP.has(name)));
  const reply = Promise.withResolvers<IncomingMessage>();
  // A connection of its own, so that a failure before it stands means that nothing was sent.
  const sent = (url.protocol === "https:" ? secure : plain)(url, {
    method: given.method,
    headers: { ...headers, [PASSED]: "1" },
    agent: false,
    signal: given.signal,
  });
  let connected = false;
  const slow = setTimeout(() => sent.destroy(new Error("The connection timed out.")), CONNECT_MS);
  sent.once("socket", (socket) => {
    socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => {
      connected = true;
      clearTimeout(slow);
    });
  });
  sent.once("response", reply.resolve);
  sent.once("error", reply.reject);
  // The writer can answer before it has read the whole body, as when it refuses it.
  if (given.body) void pipeline(Readable.fromWeb(given.body as never), sent).catch(reply.reject);
  else sent.end();
  let answer: IncomingMessage;
  try {
    answer = await reply.promise;
  } catch (cause) {
    if (!connected) throw noWriter(cause);
    throw new GroveIndexError(
      "unavailable",
      "The server that writes the index did not answer. The request may have been done.",
      { hint: "Send it again: that is safe.", cause },
    );
  } finally {
    clearTimeout(slow);
  }
  const back = new Headers();
  for (const [name, value] of Object.entries(answer.headers))
    if (value !== undefined && !HOP.has(name)) back.set(name, String(value));
  const status = answer.statusCode!;
  const empty = given.method === "HEAD" || [204, 205, 304].includes(status);
  if (empty) answer.resume();
  return new Response(empty ? null : (Readable.toWeb(answer) as ReadableStream), {
    status,
    headers: back,
  });
}
