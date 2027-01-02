import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { zipSync } from "fflate";
import { PNG } from "pngjs";
import { cleanupLast, tempDir } from "../helpers/fixture.ts";

test("folder OCR keeps image diagnostics quiet and reports unread files", async (t) => {
  const folder = await tempDir("quiet-ocr");
  cleanupLast(t, folder);
  for (const size of [12, 128]) {
    const image = new PNG({ width: size, height: size });
    // Reproducible noise. The small icon triggers Tesseract's empty page diagnostic.
    let seed = 1;
    for (let i = 0; i < image.data.length; i++) {
      seed = (seed * 16807) % 2147483647;
      image.data[i] = i % 4 === 3 ? 255 : seed % 256;
    }
    const bytes = PNG.sync.write(image);
    await writeFile(join(folder, size + ".png"), bytes);
    if (size === 12) {
      await writeFile(join(folder, "icons.zip"), zipSync({ "icon.png": bytes }));
      await writeFile(
        join(folder, "message.eml"),
        [
          "From: sender@example.org",
          "Subject: icon",
          "MIME-Version: 1.0",
          'Content-Type: multipart/mixed; boundary="part"',
          "",
          "--part",
          "Content-Type: text/plain",
          "",
          "Icon attached",
          "--part",
          "Content-Type: image/png",
          'Content-Disposition: attachment; filename="logo.png"',
          "Content-Transfer-Encoding: base64",
          "",
          bytes.toString("base64"),
          "--part--",
          "",
        ].join("\r\n"),
      );
    }
  }
  await writeFile(join(folder, "broken.pdf"), Buffer.from([0, 1, 2, 3, 4, 5]));
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [
    "src/cli.ts",
    "index",
    folder,
    "--embedder",
    "scripted",
    "--state",
    join(folder, ".state"),
  ]);
  assert.equal(stderr, "");
  assert.match(
    stdout,
    /^indexed: 5 written, 0 removed, 2 images, .*\n1 not fully read:\nnot fully read: broken\.pdf \(Unsupported media type application\/octet-stream\)\n$/,
  );
});
