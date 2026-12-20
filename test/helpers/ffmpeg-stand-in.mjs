// A stand-in `ffmpeg`: a plain Node script that answers the three calls GroveIndex makes for a
// video from a JSON config kept beside it at `<this file>.json`.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const config = JSON.parse(readFileSync(`${fileURLToPath(import.meta.url)}.json`, "utf8"));
if (config.log) appendFileSync(config.log, `${JSON.stringify(args)}\n`);

const input = args[args.indexOf("-i") + 1] ?? "";
const video = config.videos?.[basename(input)];
if (!video) {
  process.stderr.write(`${input}: No such file or directory\n`);
  process.exit(1);
}

const map = args.indexOf("-map") >= 0 ? args[args.indexOf("-map") + 1] : undefined;
if (map === undefined) {
  const out = [`Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '${input}':`];
  out.push(
    video.durationS === undefined
      ? "  Duration: N/A, start: 0.000000, bitrate: N/A"
      : `  Duration: ${clock(video.durationS)}, start: 0.000000, bitrate: 1205 kb/s`,
  );
  if (video.video) {
    out.push("  Stream #0:0[0x1](und): Video: h264 (High), yuv420p, 1280x720, 30 fps");
  }
  if (video.cover) {
    out.push("  Stream #0:2: Video: mjpeg, yuvj420p, 600x600 (attached pic)");
  }
  if (video.audio) {
    out.push("  Stream #0:1[0x2](und): Audio: aac (LC), 44100 Hz, stereo, fltp, 128 kb/s");
  }
  out.push("At least one output file must be specified");
  process.stderr.write(`${out.join("\n")}\n`);
  process.exit(1);
} else if (map === "0:v:0") {
  const pattern = args[args.length - 1];
  const lines = [];
  video.frames.forEach((f, i) => {
    writeFileSync(pattern.replace("%06d", String(i + 1).padStart(6, "0")), f.caption);
    const pts = Math.round(f.t * 12800);
    lines.push(
      `[Parsed_showinfo_1 @ 0x5581] n:${String(i).padStart(4)} pts:${String(pts).padStart(7)} pts_time:${f.t}       duration:    512 duration_time:0.04    fmt:yuv420p cl:left sar:1/1 s:1280x720 i:P iskey:1 type:I`,
    );
  });
  process.stderr.write(`${lines.join("\n")}\n`);
} else if (map === "0:a:0") {
  process.stdout.write(readFileSync(video.wav));
}

function clock(s) {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = (s - h * 3600 - m * 60).toFixed(2).padStart(5, "0");
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${rest}`;
}
