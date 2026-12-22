/** Mints signed read tokens with WebCrypto, in any JavaScript runtime. Loads no `node:` module. */
import { GroveIndexError } from "./errors.ts";
import { fromBase64, toBase64 } from "./portable.ts";
import type { FilterTerm } from "./store.ts";

export interface TokenOptions {
  /** The `secret` of a signing key: an Ed25519 private key as PKCS #8 PEM. */
  privateKey: string;
  /** The `keyId` of the signing key's entry on the server. */
  keyId: string;
  /** When the token ends, in Unix seconds. */
  expiresAt: number;
  /** The collections it may read; every collection of the signing key when absent. */
  collections?: string[];
  /** Terms every document it reads must match, besides the signing key's own. */
  filter?: FilterTerm[];
  /** An opaque user id, which the server logs. */
  sub?: string;
  /** An id for the token, which the server logs. */
  jti?: string;
}

const urlSafe = (bytes: Uint8Array) =>
  toBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

const OPS = ["=", "!=", "<", ">", "<=", ">=", "has", "in"];
const isScalar = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);
const isTerm = ({ field, op, value }: Partial<Record<keyof FilterTerm, unknown>>) =>
  typeof field === "string" &&
  OPS.includes(op as string) &&
  (op === "in" ? Array.isArray(value) && value.every(isScalar) : isScalar(value));

function problem(o: TokenOptions): string | undefined {
  if (!/^[a-zA-Z0-9-]+$/.test(o.keyId ?? "")) return "keyId must be a signing key's id.";
  if (!Number.isSafeInteger(o.expiresAt) || o.expiresAt * 1000 <= Date.now())
    return "expiresAt must be a time to come, in whole Unix seconds.";
  if (
    o.collections !== undefined &&
    !(Array.isArray(o.collections) && o.collections.every((c) => typeof c === "string" && c))
  )
    return "collections must be an array of names.";
  if (o.filter !== undefined && !(Array.isArray(o.filter) && o.filter.every((t) => t && isTerm(t))))
    return "filter must be an array of filter terms.";
  if ([o.sub, o.jti].some((v) => v !== undefined && typeof v !== "string"))
    return "sub and jti must be strings.";
  return;
}

/** A token for the documents a signing key may read, or fewer. Mint it where the key is safe. */
export async function mintToken(o: TokenOptions): Promise<string> {
  const wrong = problem(o);
  if (wrong) throw new GroveIndexError("invalid_input", wrong);
  const algorithm = { name: "Ed25519" };
  let key: Awaited<ReturnType<typeof crypto.subtle.importKey>>;
  try {
    const body = /^-----BEGIN PRIVATE KEY-----([\s\S]+)-----END PRIVATE KEY-----\s*$/.exec(
      o.privateKey.trimStart(),
    )![1]!;
    const der = fromBase64(body.replace(/\s/g, ""));
    key = await crypto.subtle.importKey("pkcs8", new Uint8Array(der), algorithm, false, ["sign"]);
  } catch {
    // The cause may quote the key.
    throw new GroveIndexError("invalid_input", "privateKey must be an Ed25519 private key in PEM.");
  }
  const claims = {
    tid: "default",
    iat: Math.floor(Date.now() / 1000),
    exp: o.expiresAt,
    ...(o.collections && { col: o.collections }),
    ...(o.filter && { flt: o.filter }),
    ...(o.sub !== undefined && { sub: o.sub }),
    ...(o.jti !== undefined && { jti: o.jti }),
  };
  const signed = `${urlSafe(text({ alg: "EdDSA", kid: o.keyId }))}.${urlSafe(text(claims))}`;
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(signed));
  return `${signed}.${urlSafe(new Uint8Array(signature))}`;
}
