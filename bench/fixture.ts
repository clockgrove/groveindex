/** A 24-image synthetic fixture: captions stand in for pixels, so the scripted embedder reads them. */
import { createHash } from "node:crypto";
import type { ImageSource } from "./fetch.ts";
import { KINDS, MANIFEST_FORMAT, type Kind, type Manifest } from "./manifest.ts";

/** Each kind's two groups, each of two captioned images. */
const SUBJECTS: Record<Kind, Record<string, string[]>> = {
  photo: {
    birds: [
      "outdoor photo of a small brown bird on a branch",
      "outdoor photo of a small brown bird on a fence",
    ],
    bridges: [
      "outdoor photo of an old stone bridge over a river",
      "outdoor photo of an iron bridge over a river",
    ],
  },
  screenshot: {
    "phone-app": [
      "screenshot of a settings screen in a phone app",
      "screenshot of a login screen in a phone app",
    ],
    spreadsheets: [
      "screenshot of a spreadsheet with a table of totals",
      "screenshot of a spreadsheet with a table of names",
    ],
  },
  diagram: {
    "bar-charts": [
      "diagram with a bar chart of monthly rainfall",
      "diagram with a bar chart of yearly sales",
    ],
    flowcharts: [
      "diagram of a login process as a flow chart with boxes",
      "diagram of an order process as a flow chart with boxes",
    ],
  },
  illustration: {
    foxes: [
      "hand-drawn watercolor illustration of a red fox in snow",
      "hand-drawn watercolor illustration of a sleeping fox in grass",
    ],
    ships: [
      "hand-drawn ink illustration of a sailing ship at sea",
      "hand-drawn ink illustration of a sailing ship in a storm",
    ],
  },
  icon: {
    houses: ["outline icon of a house", "filled icon of a house"],
    cameras: ["outline icon of a camera", "filled icon of a camera"],
  },
  "pixel-art": {
    "pixel-houses": ["pixel art house with a red roof", "pixel art house with a blue roof"],
    "pixel-hearts": ["pixel art heart in red", "pixel art heart in gold"],
  },
};

export const FIXTURE_LOOKS: Record<string, string> = {};

export function buildFixtureManifest(): Manifest {
  const images: Manifest["images"] = [];
  const labels: Manifest["labels"] = [];
  let n = 0;
  for (const kind of KINDS) {
    for (const [group, looks] of Object.entries(SUBJECTS[kind])) {
      for (const look of looks) {
        const id = `fx-${String(++n).padStart(2, "0")}`;
        FIXTURE_LOOKS[id] = look;
        const side = kind === "pixel-art" ? 16 : 64;
        images.push({
          id,
          file: `${kind}_${n}.png`,
          url: `https://fixtures.invalid/bench/${id}.png`,
          sha256: createHash("sha256").update(look).digest("hex"),
          width: side,
          height: side,
          license: "CC0",
          licenseVersion: "1.0",
          licenseUrl: "https://creativecommons.org/publicdomain/zero/1.0/",
          creator: "fixture",
          title: look,
          landingUrl: `https://fixtures.invalid/bench/${id}`,
        });
        labels.push({ image: id, kind, group });
      }
    }
  }
  return {
    format: MANIFEST_FORMAT,
    description: "Synthetic 24-image fixture for the offline bench test. Not the labelled library.",
    strata: {
      kinds: [...KINDS],
      groups: [...new Set(labels.map((l) => l.group))],
    },
    prompts: {},
    images,
    labels,
    lookQueries: images.map((i) => i.id),
    // Not pooled or judged: `poolCandidates` and `judgeRelevance` with the scripted providers do
    // that. "sailing ship at sea" is answered by two images only, so it is dropped.
    writtenQueries: [
      { id: "wq-1", kind: "photo", text: "photo of a bird" },
      { id: "wq-2", kind: "screenshot", text: "screenshot of a screen" },
      { id: "wq-3", kind: "diagram", text: "bar chart" },
      { id: "wq-4", kind: "illustration", text: "illustration of a fox" },
      { id: "wq-5", kind: "icon", text: "icon of a house" },
      { id: "wq-6", kind: "pixel-art", text: "pixel art house" },
      { id: "wq-7", kind: "illustration", text: "sailing ship at sea" },
    ],
  };
}

/** Image bytes are the caption, which `ScriptedEmbedder` embeds as text. */
export function fixtureSource(): ImageSource {
  buildFixtureManifest();
  return { bytes: async (image) => Buffer.from(FIXTURE_LOOKS[image.id] ?? "") };
}
