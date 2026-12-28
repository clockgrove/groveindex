/** The slowest saves, with what the server's log says ran beside each. */

interface Piece {
  failed?: boolean;
  startedAt: number;
  latencyMs: number;
}

/** A save as its caller timed it. */
export interface Save {
  what: string;
  /** When it was answered, or failed. */
  at: number;
  ms: number;
  /** Whether it failed, `ms` after it was sent. */
  failed?: boolean;
}

/**
 * Says which saves were the slowest and what ran beside each, by what `read` gives of the server's
 * log. A log that cannot be read is told as that, and ends nothing.
 */
export async function saySlowest(
  saves: Save[],
  read: () => Promise<string>,
  say: (line: string) => void,
): Promise<void> {
  let log: string | undefined;
  try {
    log = await read();
  } catch (error) {
    say(`The server's log could not be read, so what ran beside these saves is unknown: ${error}`);
  }
  for (const line of slowest(saves, log)) say(line);
}

/**
 * Gives the saves that failed and then the slowest, the slowest first, each with the server's
 * `upkeep` and `publish` lines whose work overlapped it. A line is written when its work is over.
 * Without a log it says nothing of what ran beside them.
 */
export function slowest(saves: Save[], log: string | undefined, most = 10): string[] {
  const failures: string[] = [];
  const work = (log ?? "").split("\n").flatMap((line) => {
    // The first line can be cut short, and the server prints some plain ones.
    if (!line.startsWith("{") || !line.endsWith("}")) return [];
    const entry: { time: string; event: string; latencyMs: number; work?: Piece[] } =
      JSON.parse(line);
    const { time, event, latencyMs } = entry;
    if (event !== "upkeep" && event !== "publish") return [];
    if (event === "upkeep")
      for (const piece of entry.work ?? [])
        if (piece.failed) failures.push(JSON.stringify({ ...entry, work: [piece] }));
    // A single upkeep may build several columns and then merge two tables.
    // Older servers logged only the window of the whole upkeep.
    if (
      event === "upkeep" &&
      entry.work?.length &&
      entry.work.every((piece) => piece.startedAt !== undefined)
    )
      return entry.work.map((piece) => ({
        line: JSON.stringify({ ...entry, work: [piece] }),
        from: piece.startedAt,
        to: piece.startedAt + piece.latencyMs,
      }));
    const to = Date.parse(time);
    return [{ line, from: to - latencyMs, to }];
  });
  const lines = saves
    .toSorted((a, b) => Number(!!b.failed) - Number(!!a.failed) || b.ms - a.ms)
    .slice(0, most)
    .flatMap(({ what, at, ms, failed }) => {
      const beside = work.filter(({ from, to }) => from <= at && to >= at - ms);
      const save = `${what} ${failed ? "failed after" : "in"} ${ms} ms, ${failed ? "ended" : "answered"} at ${new Date(at).toISOString()}`;
      if (log === undefined) return [save];
      return [
        save,
        ...(beside.length
          ? beside.map(({ line }) => `  ${line}`)
          : ["  Beside it: nothing logged."]),
      ];
    });
  return failures.length ? [...lines, "Failed upkeep work", ...failures] : lines;
}
