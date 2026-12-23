import type { Transcriber } from "@clockgrove/groveconvert/media";
import { GroveIndexError } from "./errors.ts";
import { sha256Hex } from "./source.ts";

export type {
  AudioInput,
  AudioSamples,
  TranscribeOptions,
  Transcriber,
  Transcript,
  TranscriptSegment,
} from "@clockgrove/groveconvert/media";

/** Names what turned a recording into words: the transcriber, its revision and the language it was given. */
export const hearing = (t: Transcriber, language?: string): string =>
  sha256Hex(JSON.stringify([t.id, t.revision, language ?? null])).slice(0, 16);

/** Starts the mark a recording's record carries at the end of its `meta`. */
export const HEARD = ":heard=";

/** The mark a recording's record carries in its `meta`: what heard it, or "none". */
export const heardMark = (by: string | undefined): string => `${HEARD}${by ?? "none"}`;

/** The mark at the end of a record's `meta`; empty for a document with no recording to hear. */
export const markOf = (meta: string): string => {
  const at = meta.indexOf(HEARD);
  return at < 0 ? "" : meta.slice(at);
};

/** Whether a record's words came from something other than `by`. Without a transcriber nothing can hear it again. */
export const heardOtherwise = (meta: string, by: string | undefined): boolean =>
  by !== undefined && markOf(meta) !== "" && markOf(meta) !== heardMark(by);

/** Whether the transcriber runs only when the caller names it. */
export const gated = (t: Transcriber): boolean => t.paid || t.leavesMachine;

/** The refusal of a sync or put that would run a gated transcriber it did not name. */
export function transcriberNotNamed(
  t: {
    id: string;
    paid?: boolean;
    leavesMachine?: boolean;
  },
  op: "sync" | "put" = "sync",
): GroveIndexError {
  return new GroveIndexError(
    "invalid_input",
    `The transcriber "${t.id}" is paid or sends audio off this machine, so it runs only when the ${op} names it.`,
    {
      hint:
        op === "put"
          ? `Put with transcriber: "${t.id}" (gidx put --transcriber ${t.id}) to let it transcribe the audio.`
          : `Call pending() to see its seconds, then sync with transcriber: "${t.id}".`,
      details: {
        reason: "transcriber_not_named",
        transcriber: t.id,
        paid: t.paid === true,
        leavesMachine: t.leavesMachine === true,
      },
    },
  );
}
