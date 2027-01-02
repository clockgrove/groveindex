import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRegistry } from "@clockgrove/groveconvert";
import { imageFormats } from "../../src/image-formats.ts";
import { isNativeImage } from "../../src/conversion.ts";

test("folder image formats cover GroveConvert's image-producing converters", () => {
  // Recheck asset output when a converter changes, even if its accepted types don't.
  const converters = defaultRegistry().list();
  assert.deepEqual(Object.fromEntries(converters.map((c) => [c.id, c.revision])), {
    anydoc: "8",
    archive: "3",
    article: "3",
    calendar: "1",
    captions: "3",
    csv: "3",
    email: "8",
    html: "7",
    liteparse: "8",
    markdown: "8",
    pdf: "3",
    text: "2",
    xlsx: "6",
  });
  const formats = converters
    .filter((c) => ["anydoc", "archive", "email", "liteparse"].includes(c.id))
    .flatMap((c) => c.accepts)
    .filter((type) => !type.startsWith("image/") || !isNativeImage(`file.${type.slice(6)}`));
  const extensions = Object.keys(imageFormats);
  assert.deepEqual(extensions, extensions.toSorted());
  assert.deepEqual(new Set(Object.values(imageFormats)), new Set(formats));
});
