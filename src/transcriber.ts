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
  transcribe(audio: Uint8Array): Promise<TranscriptSegment[]>;
}
