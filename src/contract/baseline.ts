export type BaselinePieceName =
  "siglip2" | "text" | "reranker" | "clap" | "speech" | "ffmpeg" | "browser";

export interface BaselinePiece {
  /** Present with its pinned size; not hashed. */
  installed: boolean;
  warning?: string;
  /** The pinned version, or `not pinned` for an FFmpeg the caller names. */
  version: string;
  /** Pinned size on disk once installed. */
  bytes: number;
  title: string;
  /** Download hosts. */
  hosts: string[];
  /** Where it lives, a folder or a file. */
  path: string;
}

export interface BaselineReadiness {
  ready: boolean;
  pieces: Record<BaselinePieceName, BaselinePiece> & { cuda?: BaselinePiece };
}
