import { SecretRemoval } from "./remove-secrets.ts";
import type { Index } from "./contract/index-interface.ts";
import type { IngestJobStatus } from "./contract/jobs.ts";
import type {
  PendingResult,
  SyncContent,
  SyncDocument,
  SyncRequest,
  SyncResult,
  SyncView,
  SyncWritten,
} from "./contract/sync.ts";
import { type ReadOptions, checkDeadline, readOptions, withDeadline } from "./deadline.ts";
import { GroveIndexError } from "./errors.ts";
import { imagePixels, mediaSeconds } from "./hosted/media.ts";
import { afterRead, listingFields, modalityOf, toBase64, waitForJob } from "./portable.ts";
import {
  type ListingOmission,
  type LoadedView,
  type Source,
  type SourceDocument,
  SourceOmitted,
  type UnreadDocument,
  contentHash,
  problemOf,
  heldBytes,
  sha256Hex,
  unreadable,
  viewBytes,
  viewKind,
  viewSha256,
} from "./source.ts";
import { transcriberNotNamed } from "./transcriber.ts";
import { checkOwn } from "./own.ts";

/** `syncSource` with `wait: false` against an index that queues: the jobs still to finish. */
export interface SourceSyncQueued {
  jobs: string[];
  /** How many documents could not be sent; `errors` lists them. */
  failed?: number;
  errors?: SyncWritten["errors"];
  /** Files, sidecars and individual fields omitted during sync. */
  leftOut?: ListingOmission[];
  unread?: UnreadDocument[];
}

export type SourceSyncResult = SyncWritten | SourceSyncQueued;

/** What one sync request holds at most of its documents' media, unless a single document has more. */
const BATCH_BYTES = 128 * 1024 * 1024;

const sizeOf = (v: LoadedView): number | undefined => v.size ?? heldBytes(v)?.length;

/** How a view's image, audio or video is sent: not at all, as base64, or as a way to read it. */
type Media = "none" | "base64" | "read";

async function syncView(v: LoadedView, send: Media): Promise<SyncView> {
  const out: SyncView = { view: v.view, kind: viewKind(v), sha256: viewSha256(v) };
  if (v.anchor !== undefined) out.anchor = v.anchor;
  const pixels = v.pixels ?? (v.image === undefined ? undefined : imagePixels(v.image));
  if (pixels !== undefined) out.pixels = pixels;
  const media = v.audio ?? v.video;
  const seconds =
    v.anchor !== undefined && "startS" in v.anchor
      ? undefined
      : (v.seconds ??
        (media === undefined || media.length === 0 ? undefined : mediaSeconds(media)));
  if (seconds !== undefined) out.seconds = seconds;
  if (send === "read" && (v.read || heldBytes(v))) {
    out.read = async () => (await viewBytes(v))!;
    const size = sizeOf(v);
    if (size !== undefined) out.size = size;
  } else if (send === "base64") {
    const kind = modalityOf(viewKind(v));
    const bytes = await viewBytes(v);
    if (kind !== "text" && bytes !== undefined) out[kind] = toBase64(bytes);
  }
  if (v.text !== undefined) out.text = v.text;
  if (v.plain !== undefined) out.plain = v.plain;
  if (v.context !== undefined) out.context = v.context;
  return out;
}

async function loadContent(
  index: Index,
  source: Source,
  doc: SourceDocument,
  send: Media,
  leftOut?: ListingOmission[],
  unread?: Map<string, UnreadDocument>,
): Promise<{ content: SyncContent; size: number } | undefined> {
  try {
    const loaded = await source.load(doc, index.passageModel);
    if (loaded.problem) unread?.set(doc.id, { id: doc.id, ...loaded.problem });
    const views: SyncView[] = [];
    let failed: GroveIndexError | undefined;
    for (const v of loaded.views) {
      try {
        views.push(await syncView(v, send));
      } catch (error) {
        if (!unread || !unreadable(error)) throw error;
        failed = error;
      }
    }
    if (failed) unread?.set(doc.id, { id: doc.id, ...problemOf(failed) });
    return {
      content: {
        sha256: contentHash(loaded.sha256 ?? sha256Hex(loaded.bytes), failed),
        views,
      },
      size: loaded.views.reduce((sum, v) => sum + (sizeOf(v) ?? 0), 0),
    };
  } catch (error) {
    if (!(error instanceof SourceOmitted)) throw error;
    leftOut?.push(error.omission);
    return undefined;
  }
}

export interface SyncSourceOptions {
  rebuild?: boolean;
  batch?: number;
  transcriber?: string;
  wait?: boolean;
}

/**
 * Syncs a source: lists it, then loads and sends only the documents the backend asks for. A backend
 * that queues them is waited for, unless `wait` is false; then `jobs` names what is left to finish.
 */
export async function syncSource(
  index: Index,
  source: Source,
  o?: SyncSourceOptions & { wait?: true },
): Promise<SyncWritten>;
export async function syncSource(
  index: Index,
  source: Source,
  o?: SyncSourceOptions,
): Promise<SourceSyncResult>;
export async function syncSource(
  index: Index,
  source: Source,
  o: SyncSourceOptions = {},
): Promise<SourceSyncResult> {
  checkOwn("index", index);
  if ((await source.clean?.()) === false) {
    throw new GroveIndexError(
      "source_unclean",
      "The source has uncommitted changes, so an index built from it would not match any commit.",
      { hint: "Commit or stash the changes, then index again." },
    );
  }
  const described = await index.describe();
  const conversions = new Map<string, number>();
  if (described.removeSecrets && source.withSecretRemoval)
    source = source.withSecretRemoval(new SecretRemoval(conversions));
  const leftOut: ListingOmission[] = [];
  const unread = new Map<string, UnreadDocument>();
  const collect = (item: ListingOmission) => leftOut.push(item);
  const docs = await source.list(collect, collect);
  // The first request carries no content, so a gated transcriber's refusal could come only after
  // a rebuild had emptied the collection: ask pending() first whether the sync would run it.
  const t = described.transcriber;
  if (t !== undefined && (t.paid || t.leavesMachine) && o.transcriber !== t.id) {
    const work = await pendingListing(index, source, docs, o);
    if (work.needsTranscriber) throw transcriberNotNamed(t);
  }
  const head = await source.head?.();
  let documents = docs.map(listingFields);
  const byId = new Map(docs.map((d) => [d.id, d]));
  const batch = Math.max(1, o.batch ?? 64);

  const first: SyncRequest = { documents };
  if (head !== undefined) first.head = head;
  if (o.rebuild !== undefined) first.rebuild = o.rebuild;
  if (source.origin !== undefined) first.origin = source.origin;
  if (o.transcriber !== undefined) first.transcriber = o.transcriber;
  let result = await index.sync(first);
  const total: SyncWritten = {
    needed: [],
    written: 0,
    removed: 0,
    embeddedImages: 0,
    embeddedTexts: 0,
    embeddedAudio: 0,
    embeddedVideo: 0,
    transcribedS: 0,
  };
  const jobs: string[] = [];
  // Servers predating content.secretsRemoved reject the field. Credit their
  // accepted conversions here once the corresponding writes finish.
  const legacy = new Map<string, string[]>();
  const credit = (ids: string[], result: SyncWritten | IngestJobStatus) => {
    if (!("committed" in result ? result.committed - result.removed : result.written)) return;
    for (const id of ids) {
      const count = conversions.get(id);
      if (count && !result.errors?.some((e) => e.id === id))
        total.secretsRemoved = (total.secretsRemoved ?? 0) + count;
    }
  };
  const joining = new Map<string, IngestJobStatus>();
  const refused = new Set<string>();
  /** How often in a row the index lacked media it had been sent, by document. */
  const lacked = new Map<string, number>();
  const wanted = () => (result.needed ?? []).filter((id) => !refused.has(id));
  /** Lists a document as the index keeps it: with what it held before, if it held any. */
  const keep = (id: string, problem?: UnreadDocument) => {
    if (problem?.again) documents = documents.map((d) => (d.id === id ? afterRead(d, problem) : d));
  };
  const refuse = (item: NonNullable<SyncResult["errors"]>[number]) => {
    if (refused.has(item.id)) return;
    refused.add(item.id);
    total.failed = (total.failed ?? 0) + 1;
    total.errors = [...(total.errors ?? []), item];
  };
  const add = (r: SyncResult | IngestJobStatus) => {
    if ("joining" in r) {
      for (const before of r.joining ?? []) {
        if (!joining.has(before.job)) joining.set(before.job, before);
      }
    }
    for (const item of r.unread ?? []) {
      unread.set(item.id, item);
      keep(item.id, item);
    }
    if ("committed" in r) {
      total.written += r.committed - r.removed;
      if (r.failed) {
        total.failed = (total.failed ?? 0) + r.failed;
        total.errors = [...(total.errors ?? []), ...r.errors];
      }
    } else {
      // A document the index refused stays as the index has it, and is not sent again in this run.
      for (const item of r.errors ?? []) refuse(item);
      if ("job" in r) {
        jobs.push(r.job);
        return;
      }
      total.written += r.written;
    }
    total.removed += r.removed;
    total.embeddedImages += r.embeddedImages;
    total.embeddedTexts += r.embeddedTexts;
    total.embeddedAudio += r.embeddedAudio;
    total.embeddedVideo += r.embeddedVideo;
    total.transcribedS += r.transcribedS;
    if (r.secretsRemoved) total.secretsRemoved = (total.secretsRemoved ?? 0) + r.secretsRemoved;
  };
  add(result);

  while (wanted().length > 0) {
    const needed = wanted();
    const ids: string[] = [];
    const content = new Map<string, SyncContent>();
    let size = 0;
    // A document whose media the index lacked goes alone: nothing else's media is beside it then.
    const alone = needed.find((id) => lacked.has(id));
    for (const id of alone === undefined ? needed.slice(0, batch) : [alone]) {
      if (size >= BATCH_BYTES) break;
      ids.push(id);
      const doc = byId.get(id);
      if (doc === undefined) {
        throw new GroveIndexError(
          "invalid_input",
          `The index asked for "${id}", which the source did not list.`,
          {
            details: { id },
          },
        );
      }
      const loaded = await loadContent(
        index,
        source,
        doc,
        index.readsViews ? "read" : "base64",
        leftOut,
        unread,
      );
      if (loaded === undefined) byId.delete(id);
      else {
        const removed = conversions.get(id);
        if (removed && described.acceptsSecretCounts) loaded.content.secretsRemoved = removed;
        content.set(id, loaded.content);
        keep(id, unread.get(id));
        size += loaded.size;
      }
    }
    if (byId.size !== documents.length) documents = documents.filter((d) => byId.has(d.id));
    const request: SyncRequest = {
      documents: documents.map((d) => {
        const c = content.get(d.id);
        return c === undefined ? d : { ...d, content: c };
      }),
    };
    if (head !== undefined) request.head = head;
    if (source.origin !== undefined) request.origin = source.origin;
    if (o.transcriber !== undefined) request.transcriber = o.transcriber;
    result = await index.sync(request);
    add(result);
    const again = ids.filter((id) => wanted().includes(id));
    if (!described.acceptsSecretCounts && conversions.size) {
      const accepted = ids.filter(
        (id) => conversions.has(id) && content.has(id) && !again.includes(id) && !refused.has(id),
      );
      if ("job" in result) {
        if (o.wait !== false && accepted.length) legacy.set(result.job, accepted);
      } else credit(accepted, result);
    }
    // Media that was sent and then gone from the index is sent again, a few times. A document the
    // index still lacks then has more media than the index has room to hold while it is sent.
    if (result.missing?.length && again.length) {
      for (const id of again) {
        const times = (lacked.get(id) ?? 0) + 1;
        lacked.set(id, times);
        if (times > 3)
          refuse({
            id,
            error: {
              code: "disk_full",
              message: "The index has no room to hold the document's media while it is sent.",
            },
          });
      }
      continue;
    }
    if (again.length === ids.length) {
      throw new GroveIndexError(
        "invalid_input",
        "The index asked again for content it was just given.",
        {
          details: { ids },
        },
      );
    }
  }
  await source.forget?.({ rebuild: o.rebuild === true });
  if (o.wait !== false) {
    for (const id of jobs) {
      const done = await waitForJob(index, id);
      add(done);
      const accepted = legacy.get(id);
      if (accepted) credit(accepted, done);
    }
    // A joined job may have published part of an earlier batch before this call.
    for (const [id, before] of joining) {
      const after = await waitForJob(index, id);
      add({
        ...after,
        committed: after.committed - before.committed,
        removed: after.removed - before.removed,
        failed: after.failed - before.failed,
        errors: after.errors.slice(before.failed),
        unread: (after.unread ?? []).slice(before.unread?.length ?? 0),
        embeddedImages: after.embeddedImages - before.embeddedImages,
        embeddedTexts: after.embeddedTexts - before.embeddedTexts,
        embeddedAudio: after.embeddedAudio - before.embeddedAudio,
        embeddedVideo: after.embeddedVideo - before.embeddedVideo,
        transcribedS: after.transcribedS - before.transcribedS,
        secretsRemoved: (after.secretsRemoved ?? 0) - (before.secretsRemoved ?? 0),
      });
    }
  }
  if (leftOut.length) total.leftOut = leftOut;
  if (unread.size) total.unread = [...unread.values()];
  if (o.wait === false && jobs.length) {
    return {
      jobs,
      ...(total.errors && { failed: total.failed, errors: total.errors }),
      ...(total.leftOut && { leftOut: total.leftOut }),
      ...(total.unread && { unread: total.unread }),
    };
  }
  return { ...total, needed: result.needed ?? [] };
}

/** Counts a source's pending work: sends hashes, view names, anchors and texts, never image or audio bytes. */
export async function pendingSource(
  index: Index,
  source: Source,
  o: ReadOptions & { rebuild?: boolean } = {},
): Promise<PendingResult> {
  checkOwn("index", index);
  return withDeadline(o, async () => {
    if (source.withSecretRemoval && (await index.describe(readOptions())).removeSecrets)
      source = source.withSecretRemoval(new SecretRemoval());
    if (!source.forecastCaptures) return pendingListing(index, source, await source.list(), o);
    const { docs, capture } = await source.forecastCaptures();
    const work = await pendingListing(index, source, docs, o);
    return { ...work, needed: [...work.needed, ...capture.ids], capture };
  });
}

async function pendingListing(
  index: Index,
  source: Source,
  docs: SourceDocument[],
  o: { rebuild?: boolean },
): Promise<PendingResult> {
  const documents = docs.map(listingFields);
  const request: SyncRequest = { documents };
  if (o.rebuild !== undefined) request.rebuild = o.rebuild;
  if (source.origin !== undefined) request.origin = source.origin;
  const first = await index.pending({ ...request, ...readOptions() });
  const needed = new Set(first.needed);
  checkDeadline();
  const partial = new Map<string, SyncContent>();
  const forecast = source.forecastConversions
    ? await source.forecastConversions(
        docs.filter((d) => needed.has(d.id)),
        async (id, sha256, views) => {
          partial.set(id, {
            sha256,
            views: await Promise.all(views.map((v) => syncView(v, "none"))),
          });
        },
      )
    : undefined;
  const withForecast = (r: PendingResult): PendingResult =>
    forecast === undefined ? r : { ...r, conversion: forecast };
  if (first.needed.length === 0) return withForecast(first);

  const converting = new Set(forecast?.ids);
  const withContent: SyncDocument[] = [];
  for (const [i, doc] of docs.entries()) {
    const entry = documents[i] as SyncDocument;
    const content = partial.get(doc.id);
    if (content) {
      withContent.push({ ...entry, content });
      continue;
    }
    if (!needed.has(doc.id) || converting.has(doc.id)) {
      withContent.push(entry);
      continue;
    }
    checkDeadline();
    const loaded = await loadContent(index, source, doc, "none");
    if (loaded !== undefined) withContent.push({ ...entry, content: loaded.content });
  }
  const second: SyncRequest = { documents: withContent };
  if (o.rebuild !== undefined) second.rebuild = o.rebuild;
  if (source.origin !== undefined) second.origin = source.origin;
  return withForecast(await index.pending({ ...second, ...readOptions() }));
}
