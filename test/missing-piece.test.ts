import assert from "node:assert/strict";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { folderConversions } from "../src/conversion.ts";
import { GroveIndexError } from "../src/errors.ts";
import { loadClap } from "../src/clap.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST, WHISPER_MANIFEST } from "../src/model-manifest.ts";
import { assertModelFiles, loadSiglip2 } from "../src/siglip2.ts";
import { loadWhisper } from "../src/whisper.ts";
import { DEFAULT_VIEWPORT } from "../src/web/capture.ts";
import { type ChromiumLike, playwrightCapture } from "../src/web/playwright.ts";
import { cleanup, tempDir } from "./helpers/fixture.ts";
import { imagePdf, textPng } from "./helpers/documents.ts";

const dirs: string[] = [];
const scratch = async (): Promise<string> => {
  const d = await tempDir("gidx-missing-piece-");
  dirs.push(d);
  return d;
};
after(async () => {
  await cleanup(...dirs);
});

function assertNamesPiece(message: string, details: unknown, piece: string): void {
  assert.ok(message.includes(piece), message);
  assert.ok(message.includes("gidx setup"), message);
  assert.ok(message.includes("MCP `setup` tool"), message);
  const d = details as Record<string, unknown>;
  assert.equal(d.piece, piece);
  assert.equal(d.setup, "gidx setup");
  assert.equal(d.mcpTool, "setup");
}

describe("an error caused by a missing baseline piece names it and the fix", () => {
  it("siglip2: model_missing from an empty models folder", async () => {
    const dir = await scratch();
    await assert.rejects(assertModelFiles(dir), (e) => {
      assert.ok(e instanceof GroveIndexError);
      assert.equal(e.code, "model_missing");
      assertNamesPiece(e.message, e.details, "siglip2");
      assert.ok((e.details as { missing: string[] }).missing.length > 0);
      assert.ok((e.hint ?? "").includes("gidx setup"));
      return true;
    });
  });

  it("each model loader names its own piece, whatever manifest object it is given", async () => {
    const dir = await scratch();
    const platform = { platform: "linux", arch: "x64" };
    const cases = [
      ["siglip2", () => loadSiglip2(dir, { ...MODEL_MANIFEST }, { platform })],
      ["clap", () => loadClap(dir, { ...CLAP_MANIFEST }, { platform })],
      ["whisper", () => loadWhisper(dir, { ...WHISPER_MANIFEST }, { platform })],
    ] as const;
    for (const [piece, load] of cases) {
      await assert.rejects(load(), (e) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "model_missing");
        assertNamesPiece(e.message, e.details, piece);
        return true;
      });
    }
  });

  it("browser: an executablePath that does not exist", async () => {
    const dir = await scratch();
    let launched = false;
    const chromium: ChromiumLike = {
      async launch() {
        launched = true;
        throw new Error("unreachable");
      },
      async connect() {
        throw new Error("unused");
      },
      async connectOverCDP() {
        throw new Error("unused");
      },
    };
    await assert.rejects(
      playwrightCapture({ chromium, executablePath: join(dir, "no-shell") }).capture(
        "http://x.test/",
        { viewport: DEFAULT_VIEWPORT },
      ),
      (e) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "browser_missing");
        assertNamesPiece(e.message, e.details, "browser");
        assert.ok((e.hint ?? "").includes("gidx setup --channel chrome"));
        return true;
      },
    );
    assert.equal(launched, false);
  });

  it("browser: a headless shell whose launch fails", async () => {
    const dir = await scratch();
    const shell = join(dir, "shell");
    await writeFile(shell, "");
    let given: string | undefined;
    const chromium: ChromiumLike = {
      async launch(o) {
        given = o.executablePath;
        throw new Error("no executable");
      },
      async connect() {
        throw new Error("unused");
      },
      async connectOverCDP() {
        throw new Error("unused");
      },
    };
    await assert.rejects(
      playwrightCapture({ chromium, executablePath: shell }).capture("http://x.test/", {
        viewport: DEFAULT_VIEWPORT,
      }),
      (e) => {
        assert.ok(e instanceof GroveIndexError);
        assert.equal(e.code, "browser_missing");
        assertNamesPiece(e.message, e.details, "browser");
        return true;
      },
    );
    assert.equal(given, shell);
  });

  it("ocr: a scanned page converted without OCR keeps a needs_ocr warning that names the fix", async () => {
    const root = await scratch();
    const state = await scratch();
    const file = join(root, "scan.pdf");
    await mkdir(root, { recursive: true });
    await writeFile(file, imagePdf(await textPng("Marble foxes sing in winter")));
    const conversions = folderConversions(root, { stateDir: state });
    await conversions.load("scan.pdf", file, await stat(file));
    const status = await conversions.status();
    const warning = status.warnings.find((w) => w.id === "scan.pdf" && w.code === "needs_ocr");
    assert.ok(warning, JSON.stringify(status.warnings));
    assertNamesPiece(warning.message, warning.details, "ocr");
  });
});
