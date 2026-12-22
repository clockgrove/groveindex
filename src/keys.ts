import {
  createHash,
  createPublicKey,
  createPrivateKey,
  type KeyObject,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { CompactSign, compactVerify, decodeProtectedHeader } from "jose";
import { z } from "zod";
import { GroveIndexError } from "./errors.ts";
import type { FieldType, Fields } from "./store.ts";
import { checkTerms } from "./where.ts";
import { filterTerm } from "./wire.ts";

const identity = {
  tenantId: z.literal("default"),
  keyId: z.string().regex(/^[a-zA-Z0-9-]+$/),
};
const policy = z.strictObject({
  scope: z.enum(["read", "write"]),
  label: z.string(),
  collections: z.array(z.string().min(1)).optional(),
  baseFilter: z.array(filterTerm).min(1).optional(),
  fieldTypes: z.record(z.string(), z.enum(["string", "number", "strings", "version"])).optional(),
});
const keyEntry = policy.extend({ ...identity, secretHash: z.string().regex(/^[0-9a-f]{64}$/) });
const metricsKeyEntry = z.strictObject({
  keyId: identity.keyId,
  label: z.string(),
  secretHash: keyEntry.shape.secretHash,
});
const signingPolicy = policy.omit({ scope: true, label: true }).extend({
  maxTokenLifetimeSeconds: z.int().positive(),
  expiresAt: z.int().optional(),
  revoked: z.boolean().optional(),
});
const signingKeyEntry = signingPolicy.extend({
  ...identity,
  publicKey: z.string(),
  scope: z.literal("read"),
});
const header = z.strictObject({ alg: z.literal("EdDSA"), kid: identity.keyId });
const claims = z
  .strictObject({
    tid: identity.tenantId,
    col: policy.shape.collections,
    flt: z.array(filterTerm).optional(),
    exp: z.int(),
    iat: z.int(),
    sub: z.string().optional(),
    jti: z.string().optional(),
  })
  .refine(({ iat, exp }) => exp > iat);
export type Access = Omit<z.infer<typeof policy>, "label"> & {
  token?: true;
  keyId?: string;
  /** The signing key and claims of a token. */
  kid?: string;
  sub?: string;
  jti?: string;
};
export type KeyEntry = z.infer<typeof keyEntry>;
export type MetricsKeyEntry = z.infer<typeof metricsKeyEntry>;
export type SigningKeyEntry = z.infer<typeof signingKeyEntry>;

const id = () => randomBytes(16).toString("hex");
const digest = (s: string) => createHash("sha256").update(s).digest();
const invalid = () => new GroveIndexError("invalid_input", "Invalid server key configuration.");

// Bind each access field to one declaration, even when the key spans collections.
function pinned<T extends Access>(entry: T): T {
  if (!entry.baseFilter) return entry;
  const types: Record<string, FieldType> = Object.create(null);
  // Signing keys can also declare fields referenced only by future tokens.
  if ("publicKey" in entry) Object.assign(types, entry.fieldTypes);
  for (const t of entry.baseFilter) {
    const value = t.op === "in" ? t.value[0] : t.value;
    types[t.field] =
      entry.fieldTypes && Object.hasOwn(entry.fieldTypes, t.field)
        ? entry.fieldTypes[t.field]!
        : t.op === "has"
          ? "strings"
          : typeof value === "number"
            ? "number"
            : "string";
  }
  checkTerms(entry.baseFilter, types);
  return { ...entry, fieldTypes: types };
}

export function checkAccessFields(entry: Access, fields: Fields) {
  for (const term of entry.baseFilter ?? []) {
    if (!Object.hasOwn(fields, term.field) || fields[term.field] !== entry.fieldTypes?.[term.field])
      throw new GroveIndexError(
        "invalid_input",
        "An access field is missing or has a different type.",
      );
  }
}

export function createKey(options: z.infer<typeof policy>): { secret: string; entry: KeyEntry } {
  const secret = randomBytes(32).toString("hex");
  const validated = policy.safeParse(options);
  if (!validated.success) throw invalid();
  const entry = pinned<KeyEntry>({
    ...validated.data,
    tenantId: "default",
    keyId: id(),
    secretHash: digest(secret).toString("hex"),
  });
  return { secret: `gidx_${entry.tenantId}_${entry.keyId}_${secret}`, entry };
}

/** A credential for `/metrics` alone. */
export function createMetricsKey(options: { label?: string } = {}): {
  secret: string;
  entry: MetricsKeyEntry;
} {
  const secret = randomBytes(32).toString("hex");
  const entry = metricsKeyEntry.parse({
    keyId: id(),
    label: options.label ?? "",
    secretHash: digest(secret).toString("hex"),
  });
  return { secret: `gidxm_${entry.keyId}_${secret}`, entry };
}

/** Checks a credential for `/metrics`. API keys and tokens never pass. */
export function metricsCredentials(keys: MetricsKeyEntry[] = []) {
  const entries = z.array(metricsKeyEntry).safeParse(keys);
  if (!entries.success) throw invalid();
  const byId = new Map(entries.data.map((entry) => [entry.keyId, entry]));
  if (byId.size !== entries.data.length) throw invalid();
  return (given: string): boolean => {
    const [, keyId, secret] = /^gidxm_([^_]+)_(.+)$/.exec(given) ?? [];
    const entry = keyId ? byId.get(keyId) : undefined;
    const expected = entry ? Buffer.from(entry.secretHash, "hex") : Buffer.alloc(32);
    return timingSafeEqual(digest(secret ?? ""), expected) && entry !== undefined;
  };
}

export function createSigningKeyPair(options: z.infer<typeof signingPolicy>): {
  secret: string;
  entry: SigningKeyEntry;
} {
  const validated = signingPolicy.safeParse(options);
  if (!validated.success) throw invalid();
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    secret: pair.privateKey,
    entry: pinned({
      ...validated.data,
      scope: "read",
      tenantId: "default",
      keyId: id(),
      publicKey: pair.publicKey,
    }),
  };
}

export async function signToken(
  privateKey: string,
  kid: string,
  payload: unknown,
): Promise<string> {
  try {
    const key = createPrivateKey(privateKey);
    if (key.asymmetricKeyType !== "ed25519") throw invalid();
    return await new CompactSign(new TextEncoder().encode(JSON.stringify(claims.parse(payload))))
      .setProtectedHeader(header.parse({ alg: "EdDSA", kid }))
      .sign(key);
  } catch {
    throw new GroveIndexError("invalid_input", "Invalid token claims or Ed25519 private key.");
  }
}

type Signer = { entry: SigningKeyEntry; key: KeyObject };

async function verifyToken(
  given: string,
  signers: Map<string, Signer>,
  skew: number,
): Promise<Access | "token_expired" | undefined> {
  try {
    const { kid } = header.parse(decodeProtectedHeader(given));
    const signer = signers.get(kid);
    if (!signer || signer.entry.revoked) return;
    const { entry, key } = signer;
    const { payload } = await compactVerify(given, key, { algorithms: ["EdDSA"] });
    const { col, flt, exp, iat, sub, jti } = claims.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
    );
    const now = Math.floor(Date.now() / 1000);
    // Startup bounds every signer's lifetime by the operator ceiling.
    if (
      iat > now + skew ||
      exp - iat > entry.maxTokenLifetimeSeconds ||
      (entry.expiresAt !== undefined && (now >= entry.expiresAt || exp > entry.expiresAt)) ||
      (entry.collections && col?.some((name) => !entry.collections!.includes(name)))
    )
      return;
    if (exp <= now) return "token_expired";
    const terms = [...(entry.baseFilter ?? []), ...(flt ?? [])];
    return pinned<Access>({
      scope: "read",
      token: true,
      kid,
      sub,
      jti,
      collections: col ?? entry.collections,
      baseFilter: terms.length ? terms : undefined,
      fieldTypes: entry.fieldTypes,
    });
  } catch {
    return;
  }
}

export function credentials(
  keys: KeyEntry[],
  signingKeys: SigningKeyEntry[] = [],
  tokenLifetimeCeilingSeconds?: number,
  clockSkewSeconds = 0,
) {
  const entries = z.array(keyEntry).safeParse(keys);
  if (
    !entries.success ||
    !Array.isArray(signingKeys) ||
    !z.int().nonnegative().safeParse(clockSkewSeconds).success
  )
    throw invalid();
  if (!entries.data.length && !signingKeys.length)
    throw new GroveIndexError("invalid_input", "The server has no configured keys.");
  const signers = new Map<string, Signer>();
  for (const raw of signingKeys) {
    try {
      const entry = pinned(signingKeyEntry.parse(raw));
      if (
        signers.has(entry.keyId) ||
        entry.maxTokenLifetimeSeconds > z.int().positive().parse(tokenLifetimeCeilingSeconds) ||
        !entry.publicKey.startsWith("-----BEGIN PUBLIC KEY-----") ||
        !entry.publicKey.trimEnd().endsWith("-----END PUBLIC KEY-----") ||
        entry.publicKey.includes("PRIVATE KEY")
      )
        throw invalid();
      const key = createPublicKey(entry.publicKey);
      if (key.asymmetricKeyType !== "ed25519") throw invalid();
      signers.set(entry.keyId, { entry, key });
    } catch {
      const name = identity.keyId.safeParse(raw?.keyId);
      throw new GroveIndexError(
        "invalid_input",
        `Invalid signing key ${name.success ? name.data : "(unknown)"}. Check maxTokenLifetimeSeconds and tokenLifetimeCeilingSeconds.`,
      );
    }
  }
  const byId = new Map<string, KeyEntry>();
  for (const entry of entries.data) {
    if (byId.has(entry.keyId)) throw invalid();
    byId.set(entry.keyId, pinned(entry));
  }
  const dummy = Buffer.alloc(32);
  return async (given: string): Promise<Access | "token_expired" | undefined> => {
    if (signers.size && !given.startsWith("gidx_"))
      return verifyToken(given, signers, clockSkewSeconds);
    const [, tenant, keyId, secret] = /^gidx_([^_]+)_([^_]+)_(.+)$/.exec(given) ?? [];
    const entry = keyId ? byId.get(keyId) : undefined;
    const expected = entry ? Buffer.from(entry.secretHash, "hex") : dummy;
    return timingSafeEqual(digest(secret ?? ""), expected) && tenant === entry?.tenantId
      ? entry
      : undefined;
  };
}
