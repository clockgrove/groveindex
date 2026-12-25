/** Container sizes, by Cloudflare's names or in numbers. */
import { sizeProblem } from "../../deploy/cloudflare/size.ts";

export interface SizeInNumbers {
  vcpu: number;
  memoryMib: number;
  diskMb: number;
}

const NAMED: Record<string, SizeInNumbers> = {
  basic: { vcpu: 0.25, memoryMib: 1024, diskMb: 4_000 },
  "standard-1": { vcpu: 0.5, memoryMib: 4096, diskMb: 8_000 },
  "standard-2": { vcpu: 1, memoryMib: 6144, diskMb: 12_000 },
  "standard-3": { vcpu: 2, memoryMib: 8192, diskMb: 16_000 },
  "standard-4": { vcpu: 4, memoryMib: 12_288, diskMb: 20_000 },
};

/** A size as a deploy takes it: a name, or processors, MiB of memory and MB of disk, as in `8/24576/40000`. */
export function sizeOf(size: string): string | SizeInNumbers {
  const [vcpu, memoryMib, diskMb, ...more] = size.split("/").map(Number);
  const given =
    size.includes("/") && more.length === 0
      ? { vcpu: vcpu!, memoryMib: memoryMib!, diskMb: diskMb! }
      : size;
  if (sizeProblem(given))
    throw new Error(
      `The size ${size} is not one of ${Object.keys(NAMED).join(", ")}, or processors/MiB of memory/MB of disk.`,
    );
  return given;
}

export function inNumbers(size: string): SizeInNumbers {
  const given = sizeOf(size);
  return typeof given === "string" ? NAMED[given]! : given;
}
