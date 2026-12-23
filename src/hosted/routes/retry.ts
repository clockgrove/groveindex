/** The 429 wait rule shared by the hosted routes that retry on their own: at most two retries, each wait from `retry-after` capped at 30 s. */
export const MAX_RETRIES = 2;
const MAX_WAIT_MS = 30_000;
const DEFAULT_WAIT_MS = 1_000;

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** How long to wait before retrying, from the `retry-after` header in seconds. */
export function waitMs(headers: Headers | undefined, otherwise = DEFAULT_WAIT_MS): number {
  const raw = headers?.get("retry-after") ?? null;
  const s = Number(raw);
  if (raw === null || !Number.isFinite(s) || s < 0) return otherwise;
  return Math.min(Math.round(s * 1000), MAX_WAIT_MS);
}
