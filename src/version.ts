/** The package's version, as in package.json. A constant, so it loads in any runtime. */
export const packageVersion = "0.3.0";

/** Carries the sender's package version, on each request a client makes and each answer to it. */
export const VERSION_HEADER = "groveindex-version";

/** Whether two versions share a wire contract, which a minor release can change while the server is a preview. */
export function compatible(a: string, b: string): boolean {
  const [one, other] = [a, b].map((v) => /^(\d+)\.(\d+)\.\d/.exec(v));
  if (!one || !other) return false;
  return one[1] === other[1] && one[2] === other[2];
}
