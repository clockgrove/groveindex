import type { Transcriber } from "@clockgrove/groveconvert/media";
import { GroveIndexError } from "./errors.ts";

export type {
  AudioInput,
  AudioSamples,
  TranscribeOptions,
  Transcriber,
  Transcript,
  TranscriptSegment,
} from "@clockgrove/groveconvert/media";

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
