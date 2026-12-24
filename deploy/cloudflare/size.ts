const NAMES = ["basic", "standard-1", "standard-2", "standard-3", "standard-4"];
/** The least of each part that Cloudflare takes. */
const LEAST = { vcpu: 0.0625, memoryMib: 256, diskMb: 2000 };

/** What is wrong with a `SERVER_SIZE`, if anything is. The Durable Object would only see it at a start. */
export function sizeProblem(size: unknown): string | undefined {
  if (NAMES.includes(size as string)) return;
  const parts = Object.entries(LEAST);
  const given = typeof size === "object" && size !== null ? (size as Record<string, unknown>) : {};
  if (
    Object.keys(given).length === parts.length &&
    parts.every(([part, least]) => typeof given[part] === "number" && given[part] >= least)
  )
    return;
  return `SERVER_SIZE in wrangler.jsonc is ${JSON.stringify(size) ?? "not set"}. Set it to ${NAMES.join(", ")}, or to numbers of at least ${JSON.stringify(LEAST)}.`;
}
