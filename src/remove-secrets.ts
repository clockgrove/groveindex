import { checkCanonical } from "./canonical.ts";
import type { CanonicalDocument } from "@clockgrove/groveconvert";
import type { PutDocument } from "./contract/documents.ts";
import type { SyncRequest } from "./contract/sync.ts";
import { hash } from "node:crypto";
import type { LoadedView, SourceDocument } from "./source.ts";
import { redactSecrets, replaceSecrets } from "./secrets.ts";

function containsTitle(value: unknown, title: string): boolean {
  if (value === title) return true;
  return (
    value !== null &&
    typeof value === "object" &&
    Object.values(value).some((v) => containsTitle(v, title))
  );
}

/** One counter per request. Only copy content, leaving identifiers, addresses and media intact. */
export class SecretRemoval {
  private readonly conversions?: Map<string, number>;
  constructor(conversions?: Map<string, number>) {
    this.conversions = conversions;
  }

  removed = 0;
  private readonly pending = new Map<string, number>();

  /** A listing can include unchanged documents and be sent again with every batch. */
  defer(id: string, count: number) {
    if (count) this.pending.set(id, (this.pending.get(id) ?? 0) + count);
  }

  pendingFor(id: string) {
    return this.pending.get(id) ?? 0;
  }

  written(id: string) {
    this.removed += this.pendingFor(id);
    this.pending.delete(id);
  }

  get result() {
    return this.removed ? { secretsRemoved: this.removed } : {};
  }

  text(value: string, sourceId?: string) {
    const { text, removed } = redactSecrets(value);
    if (sourceId !== undefined && this.conversions) {
      if (removed) this.conversions.set(sourceId, (this.conversions.get(sourceId) ?? 0) + removed);
    } else this.removed += removed;
    return text;
  }

  values<T>(value: T): T {
    if (typeof value === "string") return this.text(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.values(v)) as T;
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.values(v)])) as T;
    return value;
  }

  canonical(doc: CanonicalDocument, sourceId?: string): CanonicalDocument {
    if (sourceId !== undefined && this.conversions) {
      const one = new SecretRemoval();
      const clean = one.canonical(doc);
      if (one.removed) this.conversions.set(sourceId, one.removed);
      return clean;
    }
    // Segment boundaries are UTF-16 offsets in the original markdown.
    const offsets = new Map<number, number>();
    const positions = [...new Set(doc.segments.flatMap((s) => [s.start, s.end]))].sort(
      (a, b) => a - b,
    );
    let next = 0;
    let delta = 0;
    const { text, removed } = replaceSecrets(doc.markdown, undefined, (start, end, after) => {
      while (next < positions.length && positions[next]! < end) {
        const p = positions[next++]!;
        offsets.set(p, Math.min(p, start) + delta);
      }
      delta = after - end;
    });
    this.removed += removed;
    // The title can repeat another metadata value (such as a mail subject)
    // or a heading that also supplies the section path of many passages.
    // Section names already have inline formatting stripped by the converter.
    const { title, ...metadata } = doc.metadata;
    const cleanTitle = title === undefined ? undefined : redactSecrets(title);
    if (
      title &&
      cleanTitle?.removed &&
      !containsTitle(metadata, title) &&
      !(removed && (doc.anchors.some((a) => a.section === title) || doc.markdown.includes(title)))
    )
      this.removed += cleanTitle.removed;
    const move = (p: number) => offsets.get(p) ?? p + delta;
    return {
      ...doc,
      markdown: text,
      segments: doc.segments.map((s) => ({ ...s, start: move(s.start), end: move(s.end) })),
      metadata: { ...this.values(metadata), ...(cleanTitle && { title: cleanTitle.text }) },
      anchors: doc.anchors.map(({ id, ...location }) =>
        location.section !== undefined
          ? { id, section: redactSecrets(location.section).text }
          : { id, ...this.values(location) },
      ),
      assets: doc.assets.map((a) => ({ ...a, name: this.text(a.name) })),
      warnings: doc.warnings.map((w) => ({ ...w, message: this.text(w.message) })),
      ...(doc.children && { children: doc.children.map((d) => this.canonical(d)) }),
    };
  }

  put<T extends PutDocument>(doc: T): T {
    return {
      ...doc,
      ...(doc.markdown !== undefined && { markdown: this.text(doc.markdown) }),
      ...(doc.document && { document: this.canonical(checkCanonical(doc.id, doc.document)) }),
      ...(doc.fields && { fields: this.values(doc.fields) }),
      ...(doc.metadata && { metadata: this.values(doc.metadata) }),
    };
  }

  listed<T extends Partial<SourceDocument>>(doc: T): T {
    return {
      ...doc,
      ...(doc.text !== undefined && { text: this.text(doc.text) }),
      ...(doc.passageTitle !== undefined && { passageTitle: this.text(doc.passageTitle) }),
      ...(doc.fields && { fields: this.values(doc.fields) }),
      ...(doc.metadata && { metadata: this.values(doc.metadata) }),
      ...(doc.sidecar && { sidecar: this.values(doc.sidecar) }),
    };
  }

  view<T extends Pick<LoadedView, "text" | "plain" | "context" | "anchor" | "sha256">>(v: T): T {
    const text = v.text === undefined ? undefined : this.text(v.text);
    const plain =
      v.plain === undefined ? undefined : v.plain === v.text ? text : this.text(v.plain);
    const before = v.plain ?? v.text;
    const after = plain ?? text;
    // A sync verifies the hash of the supplied view. Only translate a valid original hash.
    return {
      ...v,
      ...(text !== undefined && { text }),
      ...(plain !== undefined && { plain }),
      ...(before !== undefined &&
        after !== undefined &&
        before !== after &&
        v.sha256 === hash("sha256", before) && { sha256: hash("sha256", after) }),
      ...(v.context !== undefined && { context: this.text(v.context) }),
      ...(v.anchor && { anchor: this.values(v.anchor) }),
    };
  }

  sync<T extends SyncRequest>(req: T): T {
    return {
      ...req,
      documents: req.documents.map((d) => {
        const one = new SecretRemoval();
        const { secretsRemoved = 0, ...content } = d.content ?? {};
        const clean = {
          ...one.listed(d),
          ...(d.content && {
            content: { ...content, views: d.content.views.map((v) => one.view(v)) },
          }),
        };
        this.defer(d.id, one.removed + secretsRemoved);
        return clean;
      }),
    };
  }
}
