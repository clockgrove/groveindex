/**
 * Whether a request carries a key or token this server knows, from the same configuration the server
 * reads. The Worker asks it first, so that no request without one reaches the Durable Object or the Container.
 * The server still decides what the key may do. "expired" is a token of the server that has ended.
 */
interface Configuration {
  keys?: { keyId: string; secretHash: string }[];
  metricsKeys?: { keyId: string; secretHash: string }[];
  /** `expiresAt` is in Unix seconds. */
  signingKeys?: { keyId: string; publicKey: string; revoked?: boolean; expiresAt?: number }[];
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const fromUrl = (part: string) => bytes(part.replaceAll("-", "+").replaceAll("_", "/"));
const json = (part: string) => JSON.parse(new TextDecoder().decode(fromUrl(part)));

async function hashOf(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A token by its signature and its end. The server checks the rest. */
async function signed(
  token: string,
  signers: Configuration["signingKeys"] = [],
): Promise<boolean | "expired"> {
  const [head, claims, signature, more] = token.split(".");
  if (!head || !claims || !signature || more !== undefined) return false;
  const signer = signers.find(({ keyId }) => keyId === json(head).kid);
  if (!signer || signer.revoked) return false;
  if (signer.expiresAt !== undefined && signer.expiresAt * 1000 <= Date.now()) return false;
  const pem = signer.publicKey.replace(/-----[A-Z ]+-----|\s/g, "");
  const key = await crypto.subtle.importKey("spki", bytes(pem), { name: "Ed25519" }, false, [
    "verify",
  ]);
  const content = new TextEncoder().encode(`${head}.${claims}`);
  if (!(await crypto.subtle.verify({ name: "Ed25519" }, key, fromUrl(signature), content)))
    return false;
  return json(claims).exp * 1000 > Date.now() || "expired";
}

export async function known(
  authorization: string | null,
  configuration: string,
): Promise<boolean | "expired"> {
  const given = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1];
  if (!given) return false;
  try {
    const { keys, metricsKeys, signingKeys }: Configuration = JSON.parse(configuration);
    const [, kind, keyId, secret] = /^(gidx_[^_]+|gidxm)_([^_]+)_(.+)$/.exec(given) ?? [];
    if (!secret) return await signed(given, signingKeys);
    const entry = (kind === "gidxm" ? metricsKeys : keys)?.find((key) => key.keyId === keyId);
    // Both sides are hashes, so how long the comparison takes says nothing of the secret.
    return entry !== undefined && entry.secretHash === (await hashOf(secret));
  } catch {
    return false;
  }
}
