/** A small synthetic media set for the offline bench: WAVs the scripted classes hear, and stand-in videos. */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PNG } from "pngjs";
import { type StandInFrame, videoStandIn } from "../../test/helpers/video.ts";
import { spokenWav } from "../../test/helpers/wav.ts";
import { MEDIA_FORMAT, type MediaClip, type MediaManifest, type MediaQuery } from "./manifest.ts";

interface Audio {
  id: string;
  kind: "sound" | "speech";
  says: string;
  leadS: number;
}

const AUDIO: Audio[] = [
  { id: "birdsong-dawn", kind: "sound", says: "birdsong", leadS: 6 },
  { id: "rain-on-tin", kind: "sound", says: "rain on a tin roof", leadS: 0 },
  { id: "harbour-bell", kind: "sound", says: "harbour bell", leadS: 10 },
  { id: "talk-orchard", kind: "speech", says: "good morning\nthe orchard opens at noon", leadS: 8 },
  { id: "talk-ferry", kind: "speech", says: "welcome aboard\nthe ferry leaves at dusk", leadS: 0 },
  {
    id: "talk-market",
    kind: "speech",
    says: "fresh bread\nthe market closes early today",
    leadS: 4,
  },
];

interface Video {
  id: string;
  durationS: number;
  frames: StandInFrame[];
}

const VIDEOS: Video[] = [
  {
    id: "rowing-lake",
    durationS: 20,
    frames: [
      { t: 0, caption: "red lantern on a porch" },
      { t: 8, caption: "blue rowing boat on a calm lake" },
    ],
  },
  {
    id: "mountain-walk",
    durationS: 16,
    frames: [
      { t: 0, caption: "pine forest path" },
      { t: 6, caption: "snowy mountain ridge" },
    ],
  },
  {
    id: "harbour-dusk",
    durationS: 12,
    frames: [
      { t: 0, caption: "fishing nets drying" },
      { t: 5, caption: "lighthouse at dusk" },
    ],
  },
];

const sha256 = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");

function clip(
  id: string,
  kind: MediaClip["kind"],
  ext: string,
  bytes: Uint8Array,
  durationS: number,
): MediaClip {
  return {
    id,
    kind,
    file: `${id}.${ext}`,
    url: `https://example.org/media-bench-fixture/${id}.${ext}`,
    sha256: sha256(bytes),
    bytes: bytes.length,
    durationS,
    license: "CC0",
    licenseVersion: "1.0",
    licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
    creator: "GroveIndex fixture",
    title: id.replaceAll("-", " "),
    landingUrl: `https://example.org/media-bench-fixture/${id}`,
    foundVia: "commons",
  };
}

const PLACEHOLDER = new TextEncoder().encode("container bytes");

/** Writes the clips into `dir` and returns their manifest with the stand-in `ffmpeg` that reads the videos. */
export async function buildMediaFixture(
  dir: string,
): Promise<{ manifest: MediaManifest; ffmpeg: string; standInDir: string }> {
  await mkdir(dir, { recursive: true });
  const clips: MediaClip[] = [];
  for (const a of AUDIO) {
    const bytes = spokenWav(a.says, { leadS: a.leadS });
    await writeFile(join(dir, `${a.id}.wav`), bytes);
    clips.push(clip(a.id, a.kind, "wav", bytes, a.leadS + 4));
  }
  for (const v of VIDEOS) {
    await writeFile(join(dir, `${v.id}.mp4`), PLACEHOLDER);
    clips.push(clip(v.id, "video", "mp4", PLACEHOLDER, v.durationS));
  }
  const stand = await videoStandIn(
    Object.fromEntries(
      VIDEOS.map((v) => [`${v.id}.mp4`, { video: true, durationS: v.durationS, frames: v.frames }]),
    ),
  );
  return {
    manifest: { format: MEDIA_FORMAT, clips, queries: QUERIES },
    ffmpeg: stand.ffmpeg,
    standInDir: stand.dir,
  };
}

const at = (clip: string, startS: number, endS: number) => ({ clip, startS, endS });

/** The judged moments are where the scripted classes put them; the marked queries deliberately score below 1. */
const QUERIES: MediaQuery[] = [
  { id: "sound-birdsong", kind: "sound", words: "birdsong", matches: [at("birdsong-dawn", 0, 3)] },
  { id: "sound-rain", kind: "sound", words: "rain tin roof", matches: [at("rain-on-tin", 0, 1)] },
  // The bell is judged at a time the clip does not put it: the clip is found, the moment is missed.
  { id: "sound-bell", kind: "sound", words: "harbour bell", matches: [at("harbour-bell", 2, 4)] },
  {
    id: "speech-orchard",
    kind: "speech",
    words: "orchard opens at noon",
    matches: [at("talk-orchard", 2, 4)],
  },
  {
    id: "speech-ferry",
    kind: "speech",
    words: "ferry leaves at dusk",
    matches: [at("talk-ferry", 2, 4)],
  },
  {
    id: "speech-market",
    kind: "speech",
    words: "market closes early",
    matches: [at("talk-market", 6, 8)],
  },
  {
    id: "video-boat",
    kind: "video",
    words: "blue rowing boat on a calm lake",
    matches: [at("rowing-lake", 8, 20)],
  },
  {
    id: "video-ridge",
    kind: "video",
    words: "snowy mountain ridge",
    matches: [at("mountain-walk", 6, 16)],
  },
  // Another clip says "dusk" and ranks first.
  {
    id: "video-lighthouse",
    kind: "video",
    words: "lighthouse at dusk",
    matches: [at("harbour-dusk", 5, 12)],
  },
  // No clip says the word: the clip comes up last of the eight.
  { id: "video-kayak", kind: "video", words: "kayak", matches: [at("rowing-lake", 0, 8)] },
];

// The stand-in ffmpeg writes caption bytes for the scripted embedder. Hosted
// image inputs need a real image, so give each caption a distinct solid colour.
export function fixtureFrame(caption: Uint8Array): Uint8Array {
  const image = new PNG({ width: 32, height: 32 });
  image.data.fill(
    createHash("sha256").update(caption).digest().subarray(0, 3).toString("hex") + "ff",
    "hex",
  );
  return PNG.sync.write(image);
}
