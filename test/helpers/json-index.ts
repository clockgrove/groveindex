import type { Index } from "../../src/contract/index-interface.ts";
import { GroveIndexError } from "../../src/errors.ts";
import { own } from "../../src/own.ts";

const roundTrip = <T>(value: T): T =>
  value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);

/**
 * A stand-in for a remote backend: every call's arguments and every result cross a JSON
 * serialisation, and a GroveIndexError crosses it as plain code, message, hint and details.
 */
export function jsonIndex(inner: Index): Index {
  const call = async <A extends unknown[], R>(fn: (...a: A) => Promise<R>, ...args: A) => {
    try {
      const sent = args.map((arg) => {
        if (arg && typeof arg === "object" && "signal" in arg) {
          const { signal, ...body } = arg;
          return { ...roundTrip(body), signal };
        }
        return roundTrip(arg);
      });
      return roundTrip(await fn(...(sent as A)));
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
  return own<Index>("index", {
    warm: (o) => call((x) => inner.warm(x), o),
    describe: (o) => call((x) => inner.describe(x), o),
    collections: (o) => call((x) => inner.collections(x), o),
    sync: (r) => call((x) => inner.sync(x), r),
    pending: (r) => call((x) => inner.pending(x), r),
    heldViews: (r) => call((x) => inner.heldViews(x), r),
    heldDocuments: (r) => call((x) => inner.heldDocuments(x), r),
    get: (r) => call((x) => inner.get(x), r),
    list: (r = {}) => call((x) => inner.list(x), r),
    find: (q) => call((x) => inner.find(x), q),
    exampleVector: (e, space, o) =>
      call((x, sp, op) => inner.exampleVector(x, sp, op), e, space, o),
    outliers: (r) => call((x) => inner.outliers(x), r),
    status: (o) => call((x) => inner.status(x), o),
    put: (d, o) => call((x, y) => inner.put(x, y), d, o),
    submit: (r) => call((x) => inner.submit(x), r),
    job: (id) => call((x) => inner.job(x), id),
    controlJob: (id, action) => call((x, y) => inner.controlJob(x, y), id, action),
    patch: (selector, fields) => call((x, y) => inner.patch(x, y), selector, fields),
    remove: (ids) => call((x) => inner.remove(x), ids),
  });
}
