import type { Index } from "../../src/contract.ts";
import { GroveIndexError } from "../../src/errors.ts";

const roundTrip = <T>(value: T): T =>
  value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);

/**
 * A stand-in for a remote backend: every call's arguments and every result cross a JSON
 * serialisation, and a GroveIndexError crosses it as plain code, message, hint and details.
 */
export function jsonIndex(inner: Index): Index {
  const call = async <A extends unknown[], R>(fn: (...a: A) => Promise<R>, ...args: A) => {
    try {
      return roundTrip(await fn(...(roundTrip(args) as A)));
    } catch (e) {
      if (!(e instanceof GroveIndexError)) throw e;
      const wire = roundTrip({
        code: e.code,
        message: e.message,
        hint: e.hint,
        details: e.details,
      });
      throw new GroveIndexError(wire.code, wire.message, {
        ...(wire.hint !== undefined && { hint: wire.hint }),
        details: wire.details,
      });
    }
  };
  return {
    describe: () => call(() => inner.describe()),
    collections: () => call(() => inner.collections()),
    sync: (r) => call((x) => inner.sync(x), r),
    pending: (r) => call((x) => inner.pending(x), r),
    heldViews: (r) => call((x) => inner.heldViews(x), r),
    get: (r) => call((x) => inner.get(x), r),
    list: (r = {}) => call((x) => inner.list(x), r),
    find: (q) => call((x) => inner.find(x), q),
    exampleVector: (e, space, o) =>
      call((x, sp, op) => inner.exampleVector(x, sp ?? undefined, op ?? undefined), e, space, o),
    rank: (r) => call((x) => inner.rank(x), r),
    status: (o) => call((x) => inner.status(x), o),
    put: (d, o) => call((x, y) => inner.put(x, y), d, o),
    patch: (selector, fields) => call((x, y) => inner.patch(x, y), selector, fields),
    remove: (ids) => call((x) => inner.remove(x), ids),
  };
}
