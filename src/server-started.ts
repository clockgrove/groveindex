import os from "node:os";
import { reportedMemory } from "./memory.ts";
import { packageVersion } from "./version.ts";

function read<T>(probe: () => T): T | undefined {
  try {
    return probe();
  } catch {
    return undefined;
  }
}

export function serverStarted() {
  const model = read(() => os.cpus()[0]?.model.trim());
  const parallelism = read(() => os.availableParallelism());
  return {
    event: "started",
    version: packageVersion,
    cpuModel: model && model !== "unknown" ? model : undefined,
    availableParallelism: parallelism && parallelism > 0 ? parallelism : undefined,
    memoryBytes: reportedMemory(),
  };
}
