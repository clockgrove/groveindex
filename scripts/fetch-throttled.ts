/** How many times a throttled request (429 or 503) is tried again, by default. */
export const THROTTLE_RETRIES = 6;
/** The longest one wait between tries may be, whatever `Retry-After` asks. */
const MAX_WAIT_MS = 5 * 60_000;

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The wait `Retry-After` asks for (seconds or an HTTP date), else `fallbackMs`; at most MAX_WAIT_MS. */
export function retryAfterMs(header: string | null, fallbackMs: number, now = Date.now()): number {
  const value = header?.trim() ?? "";
  let ms = fallbackMs;
  if (/^\d+$/.test(value)) ms = Number(value) * 1000;
  else if (value !== "" && !Number.isNaN(Date.parse(value)))
    ms = Math.max(0, Date.parse(value) - now);
  return Math.min(ms, MAX_WAIT_MS);
}

export interface ThrottleOptions {
  /** Each try's own time limit. */
  timeoutMs: number;
  /** Tries after the first one, on 429 or 503. */
  retries?: number;
  /** Waits between tries; replaced in tests. */
  sleep?: (ms: number) => Promise<void>;
  headers?: Record<string, string>;
}

/**
 * Fetches `url`, waiting and trying again while the host answers 429 or 503: as long as its
 * `Retry-After` asks, else 2, 4, 8 … s. Returns the last answer, whatever its status.
 */
export async function fetchThrottled(
  f: typeof fetch,
  url: string,
  o: ThrottleOptions,
): Promise<Response> {
  const retries = o.retries ?? THROTTLE_RETRIES;
  const sleep = o.sleep ?? wait;
  for (let attempt = 0; ; attempt++) {
    const res = await f(url, {
      ...(o.headers ? { headers: o.headers } : {}),
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    if ((res.status !== 429 && res.status !== 503) || attempt >= retries) return res;
    await res.body?.cancel();
    await sleep(retryAfterMs(res.headers.get("retry-after"), 2000 * 2 ** attempt));
  }
}
