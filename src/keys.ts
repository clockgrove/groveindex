import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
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
const signingKeyEntry = z.strictObject({ ...identity, publicKey: z.string() });
export type KeyEntry = z.infer<typeof keyEntry>;
export type SigningKeyEntry = z.infer<typeof signingKeyEntry>;

const id = () => randomBytes(16).toString("hex");
const digest = (s: string) => createHash("sha256").update(s).digest();
const invalid = () => new GroveIndexError("invalid_input", "Invalid server key configuration.");

// Bind each access field to one declaration, even when the key spans collections.
function pinned(entry: KeyEntry): KeyEntry {
  if (!entry.baseFilter) return entry;
  const types: Record<string, FieldType> = Object.create(null);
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

export function checkAccessFields(entry: KeyEntry, fields: Fields) {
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
  const entry = pinned({
    ...validated.data,
    tenantId: "default",
    keyId: id(),
    secretHash: digest(secret).toString("hex"),
  });
  return { secret: `gidx_${entry.tenantId}_${entry.keyId}_${secret}`, entry };
}

export function createSigningKeyPair(): { secret: string; entry: SigningKeyEntry } {
  const pair = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    secret: pair.privateKey,
    entry: { tenantId: "default", keyId: id(), publicKey: pair.publicKey },
  };
}

export function credentials(keys: KeyEntry[], signingKeys: SigningKeyEntry[] = []) {
  const entries = z.array(keyEntry).safeParse(keys);
  const signing = z.array(signingKeyEntry).safeParse(signingKeys);
  if (!entries.success || !signing.success) throw invalid();
  if (!entries.data.length)
    throw new GroveIndexError("invalid_input", "The server has no configured keys.");
  const ids = new Set<string>();
  for (const entry of signing.data) {
    if (ids.has(entry.keyId)) throw invalid();
    ids.add(entry.keyId);
    try {
      if (
        !entry.publicKey.startsWith("-----BEGIN PUBLIC KEY-----") ||
        createPublicKey(entry.publicKey).asymmetricKeyType !== "ed25519"
      )
        throw invalid();
    } catch {
      throw invalid();
    }
  }
  const byId = new Map<string, KeyEntry>();
  for (const entry of entries.data) {
    if (byId.has(entry.keyId)) throw invalid();
    byId.set(entry.keyId, pinned(entry));
  }
  const dummy = Buffer.alloc(32);
  return (given: string) => {
    const [, tenant, keyId, secret] = /^gidx_([^_]+)_([^_]+)_(.+)$/.exec(given) ?? [];
    const entry = keyId ? byId.get(keyId) : undefined;
    const expected = entry ? Buffer.from(entry.secretHash, "hex") : dummy;
    return timingSafeEqual(digest(secret ?? ""), expected) && tenant === entry?.tenantId
      ? entry
      : undefined;
  };
}
