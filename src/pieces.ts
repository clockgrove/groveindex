/** The baseline's pieces by name, and where FFmpeg lands: free of imports, so any module may use them. */
import { join } from "node:path";
import type { BaselinePieceName } from "./contract.ts";

export const BASELINE_PIECES: BaselinePieceName[] = [
  "siglip2",
  "text",
  "reranker",
  "clap",
  "speech",
  "ffmpeg",
  "browser",
];

export const BASELINE_TITLES: Record<BaselinePieceName, string> = {
  siglip2: "SigLIP 2 image and text model",
  text: "MiniLM text model",
  reranker: "MiniLM cross-encoder",
  clap: "CLAP audio and text model",
  speech: "the chosen speech model",
  ffmpeg: "FFmpeg build",
  browser: "Chromium headless shell for web pages",
};

/** The ffmpeg-static release the FFmpeg piece is pinned to. */
export const FFMPEG_RELEASE = "b6.1.1";

/** Where `gidx setup` puts FFmpeg: `<modelsDir>/ffmpeg/<release>/ffmpeg[.exe]`. */
export function ffmpegPathFor(
  modelsDir: string,
  release: string = FFMPEG_RELEASE,
  platform: { platform: string } = { platform: process.platform },
): string {
  return join(
    modelsDir,
    "ffmpeg",
    release,
    platform.platform === "win32" ? "ffmpeg.exe" : "ffmpeg",
  );
}

/** What an error caused by a missing baseline piece carries: the fix in its message, and the piece and the fix in its `details`. */
export function missingPiece(piece: BaselinePieceName): {
  fix: string;
  details: { piece: BaselinePieceName; title: string; setup: string; mcpTool: string };
} {
  return {
    fix: `Run \`gidx setup\` (or the MCP \`setup\` tool) to install ${BASELINE_TITLES[piece]} (${piece}).`,
    details: { piece, title: BASELINE_TITLES[piece], setup: "gidx setup", mcpTool: "setup" },
  };
}
