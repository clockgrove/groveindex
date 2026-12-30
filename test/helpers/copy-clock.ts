import assert from "node:assert/strict";
import type { FolderCopy as Copy } from "../../src/folder-copy.ts";
import { isMainThread } from "node:worker_threads";

// Conversion workers inherit --import. Only serveProcess gives the server an IPC channel.
if (isMainThread && process.channel) {
  const { PULSE_MS } = await import("../../src/bucket-copy.ts");
  const { SILENT_MS } = await import("../../src/take-over.ts");
  const { FolderCopy } = await import("../../src/folder-copy.ts");
  const { until } = await import("./until.ts");

  let folder: Copy;
  const open = FolderCopy.open;
  FolderCopy.open = async (...args) => {
    folder = await open(...args);
    return folder;
  };

  let offset = 0;
  const now = performance.now.bind(performance);
  performance.now = () => now() + offset;

  const pending = new Map<AbortController, number>();
  const inTime = FolderCopy.prototype["inTime"];
  FolderCopy.prototype["inTime"] = async function (...args) {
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

  async function run(command: string) {
    if (command === "step") {
      offset += 20_000;
    } else if (command === "silence") {
      for (let elapsed = 0; elapsed <= SILENT_MS; elapsed += PULSE_MS) {
        offset += PULSE_MS;
        await folder["sign"]();
      }
    } else if (command === "expire" || command === "expireAfterStep") {
      await until(async () => pending.size > 0);
      for (const [timer, ms] of pending) {
        assert.ok(ms <= 45_000, `confirmation would wait ${ms} ms`);
        if (command === "expireAfterStep")
          assert.ok(
            ms <= 25_000,
            `the 20 seconds in line count against confirmation, got ${ms} ms`,
          );
        timer.abort();
      }
    } else {
      const idle = () =>
        until(
          async () => !folder["reaching"] && !folder["tidying"] && !folder["copy"]?.["work"].size,
        );
      await idle();
      if (command === "looks") {
        for (let i = 0; i < 3; i++) {
          folder["look"]();
          await idle();
        }
      }
    }
  }

  process.on("message", (command: string) => {
    run(command).then(
      () => process.send!(null),
      (error) => process.send!(String(error)),
    );
  });
  process.channel.unref();
}
