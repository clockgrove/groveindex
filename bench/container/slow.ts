/** The slowest saves, with what the server's log says ran beside each. */

/** A save as its caller timed it. */
export interface Save {
  what: string;
  /** When it was answered. */
  at: number;
  ms: number;
}

/**
 * Gives the slowest saves, the slowest first, each with the server's `upkeep` and `publish` lines
 * whose work overlapped it. A line is written when its work is over.
 */
export function slowest(saves: Save[], log: string, most = 10): string[] {
  const work = log.split("\n").flatMap((line) => {
    // The first line can be cut short, and the server prints some plain ones.
    if (!line.startsWith("{") || !line.endsWith("}")) return [];
    const { time, event, latencyMs } = JSON.parse(line);
    if (event !== "upkeep" && event !== "publish") return [];
    const to = Date.parse(time);
    return [{ line, from: to - latencyMs, to }];
  });
  return saves
    .toSorted((a, b) => b.ms - a.ms)
    .slice(0, most)
    .flatMap(({ what, at, ms }) => {
      const beside = work.filter(({ from, to }) => from <= at && to >= at - ms);
      return [
        `${what} in ${ms} ms, answered at ${new Date(at).toISOString()}`,
        ...(beside.length
          ? beside.map(({ line }) => `  ${line}`)
          : ["  Beside it: nothing logged."]),
      ];
    });
}
