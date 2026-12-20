import { GroveIndexError } from "./errors.ts";

/** One stretch of transcribed speech, in seconds from the start of the audio. */
export interface TranscriptSegment {
  startS: number;
  endS: number;
  text: string;
}

/** A transcriber turns encoded audio into timed text. */
export interface Transcriber {
  /** Stable name of the model. */
  readonly id: string;
  /** The pinned revision of the model, or a version for scripted transcribers. */
  readonly revision: string;
  /** Each call costs money. */
  readonly paid?: boolean;
  /** The audio is sent off this machine. */
  readonly leavesMachine?: boolean;
  /** Transcribes the clip; `language` is the code spoken in it (e.g. "en"), when known. */
  transcribe(audio: Uint8Array, options?: { language?: string }): Promise<TranscriptSegment[]>;
  /** The language code spoken in the clip (e.g. "en"), or undefined when the model cannot tell. */
  detectLanguage?(audio: Uint8Array): Promise<string | undefined>;
}

/** Whether the transcriber runs only when the caller names it. */
export const gated = (t: Transcriber): boolean => t.paid === true || t.leavesMachine === true;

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
