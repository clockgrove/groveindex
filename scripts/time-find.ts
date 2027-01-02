/** node scripts/time-find.ts <already indexed folder> [default|cpu|auto] [words] */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const [folder, only, words = "pressure testing"] = process.argv.slice(2);
if (!folder || (only && !["default", "cpu", "auto"].includes(only)))
  throw new Error("Give an indexed folder and optionally default, cpu or auto and a query.");
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const env = { ...process.env };
delete env.GROVEINDEX_DEVICE;
for (const device of only ? [only] : ["default", "cpu", "auto"]) {
  const flags = device === "default" ? [] : ["--device", device];
  for (const args of [["find", words], ["status"]]) {
    const ms = Array.from({ length: 10 }, () => {
      const start = performance.now();
      execFileSync(process.execPath, [cli, "--folder", folder, ...flags, ...args], { env });
      return Math.round(performance.now() - start);
    }).sort((a, b) => a - b);
    console.log({ device, command: args[0], medianMs: (ms[4]! + ms[5]!) / 2, ms });
  }
}
