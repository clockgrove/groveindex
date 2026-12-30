import assert from "node:assert/strict";
import { test } from "node:test";
import { GroveIndexError } from "../../src/errors.ts";
import { LanceStore } from "../../src/lance-store.ts";
import { assertSupportedPlatform } from "../../src/platform.ts";

const intelMac = { platform: "darwin", arch: "x64" };

test("assertSupportedPlatform refuses Intel Macs", () => {
  assert.throws(
    () => assertSupportedPlatform(intelMac),
    (e) =>
      e instanceof GroveIndexError &&
      e.code === "platform_unsupported" &&
      e.message.includes("Intel Macs"),
  );
});

test("assertSupportedPlatform accepts other platforms", () => {
  for (const p of [
    { platform: "darwin", arch: "arm64" },
    { platform: "linux", arch: "x64" },
    { platform: "win32", arch: "x64" },
  ]) {
    assert.doesNotThrow(() => assertSupportedPlatform(p));
  }
});

test("LanceStore.open refuses Intel Macs before importing LanceDB", async () => {
  await assert.rejects(
    LanceStore.open("/nonexistent", {
      embedders: [{ id: "x", revision: "1", dimension: 4 }],
      fields: {},
      platform: intelMac,
      importLance: () => {
        throw new Error("must not import");
      },
    }),
    (e) => e instanceof GroveIndexError && e.code === "platform_unsupported",
  );
});
