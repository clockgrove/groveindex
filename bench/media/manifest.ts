/** The media bench's manifest: format, reading, checking and the attribution text. */
import { readFile } from "node:fs/promises";
import { AUDIO_EXTENSIONS } from "../../src/audio.ts";
import { VIDEO_EXTENSIONS } from "../../src/video.ts";

export const MEDIA_FORMAT = "groveindex-media-bench/1";
export const MEDIA_KINDS = ["sound", "speech", "video"] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];
export const MEDIA_LICENSES = ["CC0", "CC BY"] as const;

export interface MediaClip {
  id: string;
  kind: MediaKind;
  /** `${id}.${ext}`. */
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  durationS: number;
  license: (typeof MEDIA_LICENSES)[number];
  licenseVersion: string;
  licenseUrl: string;
  creator: string;
  title: string;
  landingUrl: string;
  foundVia: "openverse" | "commons";
}

/** The judged moment, in the clip's own timeline. */
export interface MediaMatch {
  clip: string;
  startS: number;
  endS: number;
}

export interface MediaQuery {
  id: string;
  kind: MediaKind;
  words: string;
  matches: MediaMatch[];
}

export interface MediaManifest {
  format: typeof MEDIA_FORMAT;
  clips: MediaClip[];
  queries: MediaQuery[];
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";
const https = (v: unknown): boolean => typeof v === "string" && /^https:\/\/\S+$/.test(v);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Every problem, one line each; empty means the manifest is sound. */
export function checkMediaManifest(m: unknown): string[] {
  if (!isObject(m)) return ["manifest is not an object"];
  const problems: string[] = [];
  if (m.format !== MEDIA_FORMAT) problems.push(`format must be ${MEDIA_FORMAT}`);
  if (!Array.isArray(m.clips)) problems.push("clips must be a list");
  if (!Array.isArray(m.queries)) problems.push("queries must be a list");
  if (!Array.isArray(m.clips) || !Array.isArray(m.queries)) return problems;

  const durations = new Map<string, number>();
  const seen = new Set<string>();
  for (const raw of m.clips as unknown[]) {
    if (!isObject(raw)) {
      problems.push("a clip is not an object");
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id : "";
    const at = id || "(clip without id)";
    if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) problems.push(`${at}: id must match [a-z0-9][a-z0-9-]*`);
    else if (seen.has(id)) problems.push(`duplicate clip ${id}`);
    seen.add(id);
    const kind = raw.kind as MediaKind;
    if (!MEDIA_KINDS.includes(kind)) problems.push(`${at}: kind must be one of ${MEDIA_KINDS}`);
    if (typeof raw.file !== "string") problems.push(`${at}: file must be a string`);
    else {
      const dot = raw.file.lastIndexOf(".");
      const ext = raw.file.slice(dot + 1);
      if (dot < 1 || raw.file.slice(0, dot) !== id || ext !== ext.toLowerCase())
        problems.push(`${at}: file must be ${id}.<lowercase extension>, not ${raw.file}`);
      else if (kind === "video" ? !VIDEO_EXTENSIONS.has(ext) : !AUDIO_EXTENSIONS.has(ext))
        problems.push(
          `${at}: extension ${ext} is not ${kind === "video" ? "a video" : "an audio"} type`,
        );
    }
    if (!https(raw.url)) problems.push(`${at}: url must be https`);
    if (typeof raw.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(raw.sha256))
      problems.push(`${at}: sha256 is not 64 lowercase hex digits`);
    if (!Number.isSafeInteger(raw.bytes) || (raw.bytes as number) <= 0)
      problems.push(`${at}: bytes must be a positive integer`);
    if (!num(raw.durationS) || raw.durationS <= 0)
      problems.push(`${at}: durationS must be above 0`);
    else if (id) durations.set(id, raw.durationS);
    if (!(MEDIA_LICENSES as readonly unknown[]).includes(raw.license))
      problems.push(
        `${at}: licence ${String(raw.license)} is not one of ${MEDIA_LICENSES.join(", ")}`,
      );
    if (!text(raw.licenseVersion)) problems.push(`${at}: licenseVersion is empty`);
    if (!https(raw.licenseUrl)) problems.push(`${at}: licenseUrl must be https`);
    if (!text(raw.creator)) problems.push(`${at}: creator is empty`);
    if (!text(raw.title)) problems.push(`${at}: title is empty`);
    if (!https(raw.landingUrl)) problems.push(`${at}: landingUrl must be https`);
    if (raw.foundVia !== "openverse" && raw.foundVia !== "commons")
      problems.push(`${at}: foundVia must be openverse or commons`);
  }

  const queryIds = new Set<string>();
  for (const raw of m.queries as unknown[]) {
    if (!isObject(raw)) {
      problems.push("a query is not an object");
      continue;
    }
    const id = typeof raw.id === "string" ? raw.id : "";
    const at = `query ${id || "(without id)"}`;
    if (!id) problems.push(`${at}: id is empty`);
    else if (queryIds.has(id)) problems.push(`duplicate query ${id}`);
    queryIds.add(id);
    if (!MEDIA_KINDS.includes(raw.kind as MediaKind)) problems.push(`${at}: kind is not valid`);
    if (!text(raw.words)) problems.push(`${at}: words are empty`);
    if (!Array.isArray(raw.matches) || raw.matches.length === 0) {
      problems.push(`${at}: has no matches`);
      continue;
    }
    const clips = new Set<string>();
    for (const match of raw.matches as unknown[]) {
      if (!isObject(match)) {
        problems.push(`${at}: a match is not an object`);
        continue;
      }
      const clip = String(match.clip);
      const duration = durations.get(clip);
      if (!seen.has(clip)) problems.push(`${at}: match names ${clip}, which is not a clip`);
      if (clips.has(clip)) problems.push(`${at}: clip ${clip} matched twice`);
      clips.add(clip);
      if (!num(match.startS) || !num(match.endS) || match.startS < 0 || match.startS >= match.endS)
        problems.push(`${at}: ${clip} moment needs 0 <= startS < endS`);
      else if (duration !== undefined && match.endS > duration)
        problems.push(
          `${at}: ${clip} moment ends at ${match.endS}s, past its ${duration}s duration`,
        );
    }
  }
  return problems;
}

export async function readMediaManifest(path: string): Promise<MediaManifest> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
  const problems = checkMediaManifest(parsed);
  if (problems.length > 0)
    throw new Error(`${path} is not a sound media manifest:\n${problems.join("\n")}`);
  return parsed as MediaManifest;
}

/** Markdown naming each clip's title, creator, licence and landing page. */
export function attribution(m: MediaManifest): string {
  const lines = ["# Attribution", "", "Clips of the media bench and their licences.", ""];
  for (const c of m.clips)
    lines.push(
      `- "${c.title}" by ${c.creator}, [${c.license} ${c.licenseVersion}](${c.licenseUrl}), ${c.landingUrl} (${c.kind}, ${c.file})`,
    );
  return `${lines.join("\n")}\n`;
}
