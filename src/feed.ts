/**
 * Podcast feeds as a source: RSS 2.0 and Atom feeds, given by URL or listed in an OPML file. Each
 * item with an enclosure is one document, id `<feed URL>#<guid>`. An `audio/*` enclosure takes the
 * audio path; a `video/*` enclosure is media `video` and takes the video path (frames and audio,
 * through FFmpeg), or, with no FFmpeg found, is indexed by its text and fields and never fetched.
 * Only feeds are fetched when listing; an enclosure or transcript downloads, or is revalidated with
 * its `ETag` and `Last-Modified`, when its episode is loaded.
 * A timed transcript (VTT, SRT, or any marked `rel="captions"`) becomes the episode's transcript
 * views, so the transcriber does not run; an untimed one joins its text as one text view.
 */
import { checkDeadline, readOptions } from "./deadline.ts";
import { readFile } from "node:fs/promises";
import { parse as parseSubtitles } from "@plussub/srt-vtt-parser";
import { parseFeed, parseOpml } from "feedsmith";
import { Parser } from "htmlparser2";
import { resolveFfmpeg } from "./audio.ts";
import { GroveIndexError } from "./errors.ts";
import { audioDocument, readable, videoDocument } from "./folder.ts";
import {
  type LoadedDocument,
  type LoadedView,
  type Source,
  type SourceDocument,
  sha256Hex,
} from "./source.ts";
import type { Fields } from "./store.ts";
import { urlCache } from "./feed-fetch.ts";
import { checkVideoOptions } from "./video.ts";

export const FEED_FIELDS: Fields = {
  feed: "string",
  published: "string",
  duration: "number",
  enclosureType: "string",
  media: "string",
};

export interface FeedSourceOptions {
  /** Feed URLs. */
  feeds?: string[];
  /** The path of a local OPML file whose outlines' `xmlUrl` are feed URLs too. */
  opml?: string;
  /** Where fetched bodies are kept, content-addressed: `<state>/feeds`. */
  cacheDir: string;
  /** Fetch only public https URLs. */
  publicOnly?: boolean;
  ffmpeg?: string;
  /** Where `gidx setup` installed FFmpeg; the default models folder when absent. */
  modelsDir?: string;
  env?: NodeJS.ProcessEnv;
  /** As the folder source's: FFmpeg's scene-change threshold for a video enclosure's frames. */
  sceneThreshold?: number;
  /** As the folder source's: the longest gap, in seconds, between a video enclosure's frames. */
  frameEveryS?: number;
}

const MAX_BYTES = 32 * 1024 * 1024;
const WAV_TYPES = new Set(["audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave"]);
const VTT_TYPES = ["text/vtt"];
const SRT_TYPES = ["application/x-subrip", "application/srt", "text/srt"];
const JSON_TYPES = ["application/json"];
const HTML_TYPES = ["text/html", "application/xhtml+xml"];

interface TranscriptRef {
  url: string;
  type: string;
  rel?: string;
}

interface EpisodeMeta {
  feedUrl: string;
  guid: string;
  enclosure: { url: string; type: string; length?: number };
  transcripts: TranscriptRef[];
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "li",
  "ul",
  "ol",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "tr",
  "pre",
]);
const SKIPPED_TAGS = new Set(["script", "style"]);

/** Collapses each line's runs of spaces and drops empty runs of lines. */
function tidy(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t\r\f\v\u00a0]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Plain text of an HTML fragment, read with htmlparser2: scripts and styles dropped, block tags as
 * line breaks, entities decoded, whitespace collapsed. A `<` that opens no tag stays text.
 */
export function plainText(html: string): string {
  let out = "";
  let skipping = 0;
  const parser = new Parser(
    {
      onopentag(name) {
        if (SKIPPED_TAGS.has(name)) skipping++;
        else if (name === "br" || BLOCK_TAGS.has(name)) out += "\n";
      },
      onclosetag(name) {
        if (SKIPPED_TAGS.has(name)) skipping = Math.max(0, skipping - 1);
        else if (BLOCK_TAGS.has(name)) out += "\n";
      },
      ontext(text) {
        if (skipping === 0) out += text;
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();
  return tidy(out);
}

const mimeType = (t: string | undefined): string =>
  (t ?? "").split(";")[0]?.trim().toLowerCase() ?? "";

function mediaOf(type: string): string {
  const top = type.split("/")[0] ?? "";
  return top === "" ? "unknown" : top;
}

function seconds(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v !== "string" || !/^\d+(:\d+){0,2}(\.\d+)?$/.test(v.trim())) return undefined;
  return v
    .trim()
    .split(":")
    .reduce((acc, part) => acc * 60 + Number(part), 0);
}

function isoTime(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : new Date(t).toISOString();
}

// biome-ignore lint/suspicious/noExplicitAny: feedsmith's feed shapes differ by format; fields are checked where read.
type Loose = Record<string, any>;

function absolute(url: string, base: string): string {
  try {
    return new URL(url, base).href;
  } catch {
    return url;
  }
}

function bad(what: string, details: Record<string, unknown>): GroveIndexError {
  return new GroveIndexError("invalid_input", what, {
    hint: "Check the URL serves an RSS or Atom feed, or a transcript in VTT, SRT or JSON.",
    details,
  });
}

interface Cue {
  startS: number;
  endS: number;
  text: string;
}

/**
 * The cues of a WebVTT or SubRip body, read with @plussub/srt-vtt-parser; a cue's markup (voice,
 * class and timestamp tags) is read as HTML for its text, and empty cues are skipped.
 */
function parseCues(body: string, url: string): Cue[] {
  let entries: { from: number; to: number; text: string }[];
  try {
    entries = parseSubtitles(body.replace(/^\uFEFF/, "")).entries;
  } catch (cause) {
    throw bad(`The transcript ${url} is not WebVTT or SubRip.`, { url, error: String(cause) });
  }
  const cues: Cue[] = [];
  for (const e of entries) {
    // A WebVTT timestamp tag (`<00:00:01.000>`) does not open an HTML tag: drop it first.
    const text = plainText(e.text.replace(/<\d[\d:.]*>/g, ""));
    if (text !== "" && Number.isFinite(e.from) && Number.isFinite(e.to))
      cues.push({ startS: e.from / 1000, endS: e.to / 1000, text });
  }
  return cues;
}

function parseJsonCues(body: string, url: string): Cue[] {
  let parsed: Loose;
  try {
    parsed = JSON.parse(body);
  } catch (cause) {
    throw bad(`The transcript ${url} is not valid JSON.`, { url, error: String(cause) });
  }
  const segments: unknown = parsed?.segments;
  if (!Array.isArray(segments)) throw bad(`The transcript ${url} has no segments.`, { url });
  const cues: Cue[] = [];
  for (const s of segments as Loose[]) {
    const startS = Number(s?.startTime);
    const endS = Number(s?.endTime);
    const text = typeof s?.body === "string" ? plainText(s.body) : "";
    if (Number.isFinite(startS) && Number.isFinite(endS) && text !== "")
      cues.push({ startS, endS, text });
  }
  return cues;
}

/** How a transcript is read: `vtt`, `srt` and `json` are timed, anything else is plain text. */
function timedKind(t: TranscriptRef): "vtt" | "srt" | "json" | undefined {
  const type = mimeType(t.type);
  if (VTT_TYPES.includes(type)) return "vtt";
  if (SRT_TYPES.includes(type)) return "srt";
  if (JSON_TYPES.includes(type)) return "json";
  if (t.rel === "captions") return "srt";
  return undefined;
}

function feedUrlsOf(o: FeedSourceOptions, opml: string | undefined): string[] {
  const urls: string[] = [...(o.feeds ?? [])];
  if (opml !== undefined) {
    let parsed: ReturnType<typeof parseOpml>;
    try {
      parsed = parseOpml(opml);
    } catch (cause) {
      throw new GroveIndexError("invalid_input", `The OPML file "${o.opml}" cannot be parsed.`, {
        cause,
        details: { path: o.opml },
      });
    }
    const walk = (outlines: Loose[] | undefined): void => {
      for (const outline of outlines ?? []) {
        if (typeof outline.xmlUrl === "string" && outline.xmlUrl !== "") urls.push(outline.xmlUrl);
        walk(outline.outlines);
      }
    };
    walk(parsed.body?.outlines as Loose[] | undefined);
  }
  return [...new Set(urls)];
}

export function feedSource(o: FeedSourceOptions): Source {
  if ((o.feeds ?? []).length === 0 && o.opml === undefined) {
    throw new GroveIndexError("invalid_input", "A feed source needs feed URLs or an OPML file.", {
      hint: "Give `feeds` or `opml`.",
    });
  }
  const cache = urlCache(
    o.cacheDir,
    o.publicOnly === undefined ? {} : { publicOnly: o.publicOnly },
  );
  const { sceneThreshold, frameEveryS } = checkVideoOptions(o);
  const videoStamp = `:scene=${sceneThreshold}:every=${frameEveryS}`;
  const decodeOptions = {
    ...(o.ffmpeg === undefined ? {} : { ffmpeg: o.ffmpeg }),
    ...(o.env === undefined ? {} : { env: o.env }),
    ...(o.modelsDir === undefined ? {} : { modelsDir: o.modelsDir }),
  };

  async function episodes(feedUrl: string, ffmpeg: () => string | null): Promise<SourceDocument[]> {
    const body = await cache.get(feedUrl, { maxBytes: MAX_BYTES });
    const bytes = await cache.read(body);
    checkDeadline();
    let parsed: ReturnType<typeof parseFeed>;
    try {
      parsed = parseFeed(Buffer.from(bytes).toString("utf8"));
    } catch (cause) {
      throw new GroveIndexError("invalid_input", `${feedUrl} is not an RSS or Atom feed.`, {
        cause,
        details: { url: feedUrl },
      });
    }
    const feed = parsed.feed as Loose;
    let feedTitle: string | undefined;
    let items: Loose[];
    if (parsed.format === "rss") {
      feedTitle = feed.title;
      items = feed.items ?? [];
    } else if (parsed.format === "atom") {
      feedTitle = feed.title?.value;
      items = feed.entries ?? [];
    } else {
      throw bad(`${feedUrl} is a ${parsed.format} feed, not RSS or Atom.`, { url: feedUrl });
    }
    const atom = parsed.format === "atom";
    const out: SourceDocument[] = [];
    for (const item of items) {
      checkDeadline();
      const enc: Loose | undefined = atom
        ? (item.links ?? []).find((l: Loose) => l.rel === "enclosure" && l.href)
        : item.enclosures?.[0];
      const encUrlRaw: unknown = atom ? enc?.href : enc?.url;
      if (typeof encUrlRaw !== "string" || encUrlRaw === "") continue;
      const encUrl = absolute(encUrlRaw, feedUrl);
      const type = mimeType(enc?.type);
      const length = typeof enc?.length === "number" ? enc.length : undefined;
      const guid: string = (atom ? item.id : item.guid?.value) || encUrl;
      const link: string | undefined = atom
        ? (item.links ?? []).find((l: Loose) => (l.rel ?? "alternate") === "alternate" && l.href)
            ?.href
        : item.link;
      const title: string = atom ? (item.title?.value ?? "") : (item.title ?? "");
      const notes: string =
        (atom
          ? (item.content?.value ?? item.summary?.value)
          : (item.content?.encoded ?? item.description)) ??
        item.itunes?.summary ??
        "";
      const duration = seconds(item.itunes?.duration);
      const published = isoTime(atom ? (item.published ?? item.updated) : item.pubDate);
      const media = mediaOf(type);
      // An enclosure FFmpeg would decode, while no FFmpeg is found, loads with no views: its
      // version records that, so the episode is stale, and decoded, once FFmpeg appears.
      const undecoded =
        ((media === "audio" && !WAV_TYPES.has(type)) || media === "video") && ffmpeg() === null;
      const transcripts: TranscriptRef[] = ((item.podcast?.transcripts ?? []) as Loose[])
        .filter((t) => typeof t.url === "string" && t.url !== "")
        .map((t) => ({
          url: absolute(t.url, feedUrl),
          type: mimeType(t.type),
          ...(typeof t.rel === "string" ? { rel: t.rel } : {}),
        }));
      const metadata: EpisodeMeta = {
        feedUrl,
        guid,
        enclosure: { url: encUrl, type, ...(length === undefined ? {} : { length }) },
        transcripts,
      };
      const id = `${feedUrl}#${guid}`;
      out.push({
        id,
        path: id,
        uri: link ? absolute(link, feedUrl) : encUrl,
        version: `${guid}\n${encUrl}\n${length ?? ""}${media === "video" ? videoStamp : ""}${undecoded ? ":no-ffmpeg" : ""}`,
        passageTitle: title,
        text: `${title}\n\n${plainText(notes)}`.trim(),
        fields: {
          ...(feedTitle === undefined ? {} : { feed: feedTitle }),
          ...(published === undefined ? {} : { published }),
          ...(duration === undefined ? {} : { duration }),
          ...(type === "" ? {} : { enclosureType: type }),
          media,
        },
        metadata: metadata as unknown as Record<string, unknown>,
      });
    }
    return out;
  }

  async function transcriptViews(
    refs: TranscriptRef[],
  ): Promise<{ views: LoadedView[]; hashes: string[] }> {
    const timed = refs
      .map((t) => ({ t, kind: timedKind(t) }))
      .filter((c): c is { t: TranscriptRef; kind: "vtt" | "srt" | "json" } => c.kind !== undefined);
    const rank = (c: { t: TranscriptRef; kind: string }) => {
      const type = mimeType(c.t.type);
      if (VTT_TYPES.includes(type)) return 0;
      if (SRT_TYPES.includes(type)) return 1;
      if (JSON_TYPES.includes(type)) return 2;
      return 3;
    };
    const pick = [...timed].sort((a, b) => rank(a) - rank(b))[0];
    if (pick) {
      const got = await cache.get(pick.t.url, { maxBytes: MAX_BYTES });
      const text = Buffer.from(await cache.read(got)).toString("utf8");
      const sniffed =
        pick.t.rel === "captions" && rank(pick) === 3
          ? text.trimStart().startsWith("WEBVTT")
            ? "vtt"
            : text.trimStart().startsWith("{")
              ? "json"
              : "srt"
          : pick.kind;
      const cues =
        sniffed === "json" ? parseJsonCues(text, pick.t.url) : parseCues(text, pick.t.url);
      return {
        hashes: [got.sha256],
        views: cues.map((c, i) => ({
          view: `t${i}`,
          kind: "transcript" as const,
          anchor: { startS: c.startS, endS: c.endS },
          text: c.text,
        })),
      };
    }
    const plain = refs[0];
    if (!plain) return { views: [], hashes: [] };
    const got = await cache.get(plain.url, { maxBytes: MAX_BYTES });
    const raw = Buffer.from(await cache.read(got)).toString("utf8");
    // Only an HTML transcript has markup to read; any other is kept as its text.
    const text = HTML_TYPES.includes(mimeType(plain.type)) ? plainText(raw) : tidy(raw);
    return {
      hashes: [got.sha256],
      views: text === "" ? [] : [{ view: "transcript", kind: "text" as const, text }],
    };
  }

  return {
    origin: "feed",
    // Cached enclosures and publisher transcripts go to no service but a named transcriber.
    staysLocal: true,
    async list() {
      let opml: string | undefined;
      if (o.opml !== undefined) {
        try {
          opml = await readFile(o.opml, { encoding: "utf8", signal: readOptions().signal });
        } catch (cause) {
          throw new GroveIndexError("invalid_input", `The OPML file "${o.opml}" cannot be read.`, {
            cause,
            details: { path: o.opml },
          });
        }
      }
      checkDeadline();
      let found: string | null | undefined;
      const ffmpeg = () => {
        if (found === undefined) found = resolveFfmpeg(decodeOptions);
        return found;
      };
      // An id listed twice (a guid repeated in a feed) is one document: the first.
      const out = new Map<string, SourceDocument>();
      for (const url of feedUrlsOf(o, opml)) {
        checkDeadline();
        for (const doc of await episodes(url, ffmpeg)) if (!out.has(doc.id)) out.set(doc.id, doc);
      }
      return [...out.values()];
    },
    async load(doc: SourceDocument): Promise<LoadedDocument> {
      const meta = doc.metadata as unknown as EpisodeMeta;
      let base: LoadedDocument = { bytes: new Uint8Array(), views: [] };
      let enclosureSha = "";
      if (meta.enclosure.type.startsWith("audio/")) {
        const got = await cache.get(meta.enclosure.url);
        const bytes = await cache.read(got);
        base = await readable(bytes, () => audioDocument(bytes, decodeOptions));
        enclosureSha = base.sha256 ?? got.sha256;
      } else if (meta.enclosure.type.startsWith("video/")) {
        // With no FFmpeg the video is never fetched: its text, fields and transcript index it.
        const ffmpeg = resolveFfmpeg(decodeOptions);
        if (ffmpeg !== null) {
          const got = await cache.get(meta.enclosure.url);
          const bytes = await cache.read(got);
          base = await readable(bytes, () =>
            videoDocument(ffmpeg, got.path, bytes, { sceneThreshold, frameEveryS }),
          );
          enclosureSha = base.sha256 ?? got.sha256;
        }
      }
      const transcript = await transcriptViews(meta.transcripts);
      return {
        bytes: base.bytes,
        ...(base.problem && { problem: base.problem }),
        sha256: sha256Hex(JSON.stringify([enclosureSha, ...transcript.hashes])),
        views: [...base.views, ...transcript.views],
      };
    },
  };
}
