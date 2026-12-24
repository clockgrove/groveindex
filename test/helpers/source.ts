import { execFileSync } from "node:child_process";
import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Embedder } from "../../src/embedder.ts";
import { ScriptedEmbedder } from "../../src/scripted.ts";
import type { LoadedDocument, Source, SourceDocument } from "../../src/source.ts";
import type { Fields } from "../../src/store.ts";

/** The fixture collection's declaration. */
export const FIELDS = {
  kind: "string",
  subject: "string",
  tags: "strings",
  state: "string",
  release: "version",
  license: "string",
  title: "string",
  collection: "string",
  source: "string",
} as const satisfies Fields;

/**
 * A fixture source: every `*.png` under a folder is a document. With the scripted embedder a
 * file's bytes are its caption. A `<name>.card.json` beside it holds the document's text and
 * fields, and its optional `views` maps view names to captions; otherwise the file is one view.
 */
export function folderSource(root: string): Source {
  const cards = new Map<string, { views?: Record<string, string> }>();
  return {
    async list() {
      const docs: SourceDocument[] = [];
      for (const name of (await readdir(root, { recursive: true })).sort()) {
        if (!name.endsWith(".png") || name.split(sep).includes(".git")) continue;
        const abs = join(root, name);
        const s = await stat(abs);
        const path = relative(root, abs).split(sep).join("/");
        const cardFile = abs.replace(/\.png$/, ".card.json");
        const card = JSON.parse(await readFile(cardFile, "utf8").catch(() => "{}"));
        cards.set(path, card);
        const id = path.replace(/\.png$/, "");
        const { views: _views, text, ...fields } = card;
        docs.push({
          id,
          uri: `doc://${id}`,
          path,
          version: `${s.size}:${s.mtimeMs}`,
          ...(text !== undefined && { text }),
          fields,
        });
      }
      return docs;
    },
    async load(doc): Promise<LoadedDocument> {
      const bytes = new Uint8Array(await readFile(join(root, doc.path)));
      const views = cards.get(doc.path)?.views;
      return {
        bytes,
        views: views
          ? Object.entries(views).map(([view, caption]) => ({ view, image: Buffer.from(caption) }))
          : [{ view: "", image: bytes }],
      };
    },
    async head() {
      try {
        return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
      } catch {
        return "";
      }
    },
  };
}

/** The scripted embedder, counting what it is asked to embed. */
export class CountingEmbedder implements Embedder {
  readonly inner = new ScriptedEmbedder();
  readonly id = this.inner.id;
  readonly revision = this.inner.revision;
  readonly dimension = this.inner.dimension;
  readonly match = this.inner.match;
  images = 0;
  texts = 0;
  async embedImages(images: Uint8Array[]): Promise<Float32Array[]> {
    this.images += images.length;
    return this.inner.embedImages(images);
  }
  async embedTexts(texts: string[]): Promise<Float32Array[]> {
    this.texts += texts.length;
    return this.inner.embedTexts(texts);
  }
  reset(): void {
    this.images = 0;
    this.texts = 0;
  }
}

/** What a project source answers about its commit; `changed` set adds `changedSince`. */
export interface SourceState {
  head: string;
  clean: boolean;
  /** What `changedSince` answers for a commit other than `head`; without it the method is absent. */
  changed?: boolean;
}

const sourceOf = (path: string): string => path.split("/")[0] as string;

/**
 * A folder source whose first path segment is each document's declared `source` field. Only the
 * sources `include` accepts are listed.
 */
export function projectSource(
  root: string,
  state: SourceState,
  include: (source: string) => boolean = () => true,
): Source {
  const inner = folderSource(root);
  return {
    async list() {
      return (await inner.list())
        .filter((d) => include(sourceOf(d.path)))
        .map((d) => ({ ...d, fields: { ...d.fields, source: sourceOf(d.path) } }));
    },
    load: (doc) => inner.load(doc),
    head: async () => state.head,
    clean: async () => state.clean,
    ...(state.changed !== undefined && {
      changedSince: async (commit: string) => commit !== state.head && state.changed === true,
    }),
  };
}

/** The commit every test source reports. */
export const HEAD = "head-1";

/** A fixture folder as a source at {@link HEAD}. */
export const withHead = (root: string): Source => ({
  ...folderSource(root),
  head: async () => HEAD,
});

/** A one-document source with named views under a stable content hash, so a view can be added. */
export function viewSource(
  views: { current: Record<string, string> },
  mtimeMs: { current: number },
) {
  const doc = (): SourceDocument => ({
    id: "turn/table",
    uri: "doc://turn/table",
    path: "turn/table.png",
    version: `1:${mtimeMs.current}`,
    fields: { kind: "photo" },
  });
  const source: Source = {
    list: async () => [doc()],
    load: async () => ({
      bytes: new Uint8Array(),
      sha256: `turntable-${Object.values(views.current).join("|")}`,
      views: Object.entries(views.current).map(([view, caption]) => ({
        view,
        image: Buffer.from(caption),
      })),
    }),
    head: async () => HEAD,
  };
  return source;
}
