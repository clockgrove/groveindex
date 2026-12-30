import { createRequire } from "node:module";
import { isMainThread, threadId } from "node:worker_threads";

// GroveConvert inherits --import in each conversion worker.
if (!isMainThread) {
  // GroveConvert resolves the CommonJS entry, whose class differs from the ESM export.
  const { LiteParse }: typeof import("@llamaindex/liteparse") = createRequire(import.meta.url)(
    "@llamaindex/liteparse",
  );
  const parse = LiteParse.prototype.parse;
  LiteParse.prototype.parse = function (input) {
    const result = parse.call(this, input);
    const started = new BroadcastChannel("liteparse-start");
    started.postMessage(threadId);
    started.close();
    return result;
  };
}
