import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync } from "node:fs";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** What a stand-in FFmpeg does: append its arguments to `log`, write the samples of the WAV `out` as its audio, `stderr` to stderr, exit `exitCode`. */
export type FakeFfmpeg = { log?: string; out?: string; stderr?: string; exitCode?: number };

const WINDOWS = process.platform === "win32";

/** The file name an FFmpeg has on this platform's PATH. */
export const FFMPEG_NAME = WINDOWS ? "ffmpeg.exe" : "ffmpeg";

// Windows spawns only real executables, so there the stand-in is a small C# program built once
// with the .NET Framework compiler every Windows install carries, reading its behaviour from
// `ffmpeg.cfg` beside it.
const PROGRAM = `using System; using System.IO;
class P { static int Main(string[] a) {
  string[] c = File.ReadAllLines(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "ffmpeg.cfg"));
  Func<int, string> at = i => i < c.Length ? c[i] : "";
  if (at(1) != "") File.AppendAllText(at(1), string.Join("\\n", a) + "\\n");
  string to = Array.Find(a, s => s.StartsWith("file:") && s.EndsWith("audio.pcm"));
  if (at(2) != "" && to != null) File.WriteAllBytes(to.Substring(5), File.ReadAllBytes(at(2)));
  if (at(3) != "") Console.Error.WriteLine(at(3));
  return int.Parse(at(0));
} }`;

let built: string | undefined;
async function windowsProgram(): Promise<string> {
  if (built !== undefined) return built;
  const dir = mkdtempSync(join(tmpdir(), "gi-ffmpeg-cs-"));
  const source = join(dir, "fake.cs");
  await writeFile(source, PROGRAM);
  const out = join(dir, "ffmpeg.exe");
  const csc = join(
    process.env.WINDIR ?? "C:\\Windows",
    "Microsoft.NET",
    "Framework64",
    "v4.0.30319",
    "csc.exe",
  );
  execFileSync(csc, ["/nologo", `/out:${out}`, source]);
  if (!existsSync(out)) throw new Error(`csc did not build ${out}`);
  built = out;
  return out;
}

/** Writes a stand-in FFmpeg named as PATH lookup finds it into `dir` and returns its path. */
export async function fakeFfmpeg(dir: string, o: FakeFfmpeg = {}): Promise<string> {
  const path = join(dir, FFMPEG_NAME);
  let pcm: string | undefined;
  if (o.out !== undefined) {
    pcm = join(dir, "audio.pcm");
    await writeFile(pcm, (await readFile(o.out)).subarray(44));
  }
  if (WINDOWS) {
    copyFileSync(await windowsProgram(), path);
    const cfg = [String(o.exitCode ?? 0), o.log ?? "", pcm ?? "", o.stderr ?? ""];
    await writeFile(join(dir, "ffmpeg.cfg"), cfg.join("\n"));
    return path;
  }
  const lines = ["#!/bin/sh"];
  if (o.log !== undefined) lines.push(`printf '%s\\n' "$@" >> '${o.log}'`);
  if (pcm !== undefined)
    lines.push(
      `for a; do case "$a" in file:*audio.pcm) /bin/cat '${pcm}' > "\${a#file:}";; esac; done`,
    );
  if (o.stderr !== undefined) lines.push(`echo '${o.stderr}' >&2`);
  lines.push(`exit ${o.exitCode ?? 0}`);
  await writeFile(path, `${lines.join("\n")}\n`);
  await chmod(path, 0o755);
  return path;
}
