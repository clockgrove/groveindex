import { modalityOf } from "./portable.ts";
import { problemOf, type ViewKind, type ReadProblem, type UnreadDocument } from "./source.ts";
import type { SyncDocument } from "./contract/sync.ts";
import type { Embedder } from "./embedder.ts";
import { GroveIndexError } from "./errors.ts";
import { CLAP_MANIFEST, MODEL_MANIFEST } from "./model-manifest.ts";
import { packageVersion } from "./version.ts";

export const textImage = () => process.env.GROVEINDEX_VARIANT === "text";
export const FULL_IMAGE = `ghcr.io/clockgrove/groveindex:${packageVersion}`;

export function missingMedia() {
  return new GroveIndexError(
    "model_missing",
    `The text image has no model for pictures, sound or video and no browser for web pages. Run the full image ${FULL_IMAGE}.`,
    {
      details: { reason: "text_image", image: FULL_IMAGE },
    },
  );
}

/** Keep the readable part of a document and report the omitted media once. */
export function availableViews<T extends { kind?: ViewKind }>(
  views: T[],
): { views: T[]; problem?: ReadProblem } {
  if (!textImage()) return { views };
  const text = views.filter((v) => modalityOf(v.kind) === "text");
  return text.length === views.length
    ? { views }
    : { views: text, problem: problemOf(missingMedia()) };
}

export function syncViews(doc: SyncDocument, unread: UnreadDocument[]): SyncDocument | undefined {
  if (!doc.content) return doc;
  const { views, problem } = availableViews(doc.content.views);
  if (!problem) return doc;
  unread.push({ id: doc.id, ...problem });
  if (!views.length && !doc.text) return undefined;
  return { ...doc, content: { ...doc.content, views } };
}

export function refusedMedia(error: unknown): error is GroveIndexError {
  return (
    error instanceof GroveIndexError &&
    error.code === "model_missing" &&
    error.details.reason === "text_image"
  );
}

// A collection records every space, including those with no rows. Keep the full
// layout on disk without loading a media tower or embedding words with it.
export function mediaLayout(kind: "image" | "audio"): Embedder {
  const { id, revision, dimension } = kind === "image" ? MODEL_MANIFEST : CLAP_MANIFEST;
  const refuse = async (): Promise<never> => {
    throw missingMedia();
  };
  return {
    id,
    revision,
    dimension: dimension!,
    embedTexts: refuse,
    ...(kind === "image" ? { embedImages: refuse } : { embedAudio: refuse }),
  };
}

export function layoutOnly(space: Embedder) {
  return textImage() && (space.id === MODEL_MANIFEST.id || space.id === CLAP_MANIFEST.id);
}
