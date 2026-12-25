/** The package's version, as in package.json. A constant, so it loads in any runtime. */
export const packageVersion = "1.0.0-rc.3";

/** Carries the sender's package version, on each request a client makes and each answer to it. */
export const VERSION_HEADER = "groveindex-version";

/** Whether two versions share a wire contract: their majors match, and before 1.0 their minors match too. */
export function compatible(a: string, b: string): boolean {
  const [one, other] = [a, b].map((v) => /^(\d+)\.(\d+)\.\d/.exec(v));
  if (!one || !other) return false;
  if (one[1] !== other[1]) return false;
  return one[1] !== "0" || one[2] === other[2];
}
