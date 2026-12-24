/** The oldest Node that runs GroveIndex, as `engines` in package.json has it. */
export const OLDEST_NODE = 26;

/** What to tell someone whose Node is older than that, or nothing. */
export function tooOld(version: string): string | undefined {
  if (Number(version.split(".")[0]) >= OLDEST_NODE) return undefined;
  return `gidx needs Node ${OLDEST_NODE} or later. This is Node ${version}.`;
}
