import assert from "node:assert/strict";
import { test } from "node:test";
import { serverScope } from "../../src/sandbox.ts";
import { checkPixels, MAX_PIXELS, oneAtATime } from "../../src/siglip2.ts";

/** The first bytes of a PNG of this size. */
function png(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  bytes[24] = 8;
  bytes[25] = 6;
  return bytes;
}

test("a picture too large to decode is refused by its header", () => {
  checkPixels(png(10_000, 10_000), 0);
  assert.throws(() => checkPixels(png(12_000, 12_000), 3), {
    code: "decode_failed",
    details: { image: 3, pixels: 144_000_000, maximum: MAX_PIXELS },
  });
  const unknown = Buffer.from("no picture");
  checkPixels(unknown, 0);
  assert.throws(() => serverScope(() => checkPixels(unknown, 0)), { code: "decode_failed" });
});

test("pictures are decoded one after the other, also after one that fails", async () => {
  let [now, most] = [0, 0];
  const decode = async (n: number) => {
    most = Math.max(most, ++now);
    await new Promise((resolve) => setTimeout(resolve, 5));
    now--;
    if (n === 1) throw new Error("broken");
    return n;
  };
  const all = await Promise.allSettled([0, 1, 2, 3].map((n) => oneAtATime(() => decode(n))));
  assert.equal(most, 1);
  assert.deepEqual(
    all.map((one) => (one.status === "fulfilled" ? one.value : "failed")),
    [0, "failed", 2, 3],
  );
});
