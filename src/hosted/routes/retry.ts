import { HttpStatusError, retryAfterMs } from "../route.ts";

/** The 429 wait rule shared by the hosted routes that retry on their own: at most two retries, each wait from `retry-after` capped at 30 s. */
export const MAX_RETRIES = 2;
const MAX_WAIT_MS = 30_000;
const DEFAULT_WAIT_MS = 1_000;

export type Sleep = (ms: number) => Promise<void>;
export const realSleep: Sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function waitMs(
  headers: Headers | Record<string, string> | undefined,
  otherwise = DEFAULT_WAIT_MS,
): number {
  const ms = headers && retryAfterMs(headers);
  return ms === undefined ? otherwise : Math.min(ms, MAX_WAIT_MS);
}

/** For SDKs that cannot honor the provider's wait themselves. */
export async function retryLimited<T>(
  send: () => Promise<T>,
  otherWait?: (error: unknown, attempt: number) => number | undefined,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (error) {
      if (attempt >= MAX_RETRIES) throw error;
      const wait =
        error instanceof HttpStatusError && error.status === 429
          ? waitMs(error.responseHeaders)
          : otherWait?.(error, attempt);
      if (wait === undefined) throw error;
      await realSleep(wait);
    }
  }
}
