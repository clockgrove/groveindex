// A stand-in `ffmpeg`: a plain Node script that answers the two calls made for a video, its
// frames and its sound, from a JSON config kept beside it at `<this file>.json`.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(`${fileURLToPath(import.meta.url)}.json`, "utf8"));
if (config.log) appendFileSync(config.log, `${JSON.stringify(args)}\n`);

const input = (args[args.indexOf("-i") + 1] ?? "").replace("file:", "");
const video = config.videos?.[basename(input)];
if (!video) {
  process.stderr.write(`${input}: No such file or directory\n`);
  process.exit(1);
}

const map = args[args.indexOf("-map") + 1];
const output = (args.find((a, i) => i > args.indexOf("-map") && a.startsWith("file:")) ?? "").slice(
  5,
);
const length = video.durationS === undefined ? "N/A" : clock(video.durationS);
const lines = [
  `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'file:${input}':`,
  `  Duration: ${length}, start: 0.000000, bitrate: 1205 kb/s`,
];
if (map === "0:V:0" ? !video.video : !video.audio) {
  process.stderr.write(`${lines.join("\n")}\nStream map '${map}' matches no streams.\n`);
  process.exit(1);
}
if (map === "0:V:0") {
  const { start = 0, end = Number.POSITIVE_INFINITY } = trimOf("-vf", /,trim=([^,]*)/);
  const report = (filter, f, n) =>
    lines.push(
      `[Parsed_showinfo_${filter} @ 0x5581] n:${String(n).padStart(4)} pts:${String(Math.round(f.t * 12800)).padStart(7)} pts_time:${f.t}       duration:    512 duration_time:0.04    fmt:yuv420p cl:left sar:1/1 s:1280x720 i:P iskey:1 type:I`,
    );
  let written = 0;
  for (const [i, f] of video.frames.entries()) {
    report(1, f, i);
    if (f.t >= end) break;
    if (f.t < start) continue;
    report(3, f, written++);
    writeFileSync(output.replace("%09d", String(written).padStart(9, "0")), f.caption);
  }
  process.stderr.write(`${lines.join("\n")}\n`);
} else {
  const { start_sample: start = 0, end_sample: end } = trimOf("-af", /,atrim=([^,]*)/);
  const samples = readFileSync(video.wav).subarray(44);
  writeFileSync(output, samples.subarray(start * 2, end && end * 2));
}

/** The numbers a trim filter names, such as `start=0:end=5`. */
function trimOf(option, filter) {
  const named = filter.exec(args[args.indexOf(option) + 1])?.[1] ?? "";
  return Object.fromEntries(
    named
      .split(":")
      .filter(Boolean)
      .map((pair) => pair.split("="))
      .map(([name, value]) => [name, Number(value)]),
  );
}

function clock(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = (s - h * 3600 - m * 60).toFixed(2).padStart(5, "0");
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${rest}`;
}
