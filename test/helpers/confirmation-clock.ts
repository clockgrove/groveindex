import type { FolderCopy } from "../../src/folder-copy.ts";

/** Expose the actual delays and let a test expire just the pending confirmations. */
export function confirmationClock(target: FolderCopy) {
  const pending = new Map<AbortController, number>();
  const inTime = target["inTime"];
  target["inTime"] = async function (...args) {
    // inTime arms the signal synchronously, before its first await. Restore
    // the native timer before yielding to any other request.
    const timeout = AbortSignal.timeout;
    const timer = new AbortController();
    let work: Promise<void>;
    try {
      AbortSignal.timeout = (ms) => {
        pending.set(timer, ms);
        return AbortSignal.any([timer.signal, timeout(ms)]);
      };
      work = inTime.apply(this, args);
    } finally {
      AbortSignal.timeout = timeout;
    }
    try {
      await work;
    } finally {
      pending.delete(timer);
    }
  };

  return pending;
}
