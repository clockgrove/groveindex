/** A 16-bit WAV whose samples are charCode/256, so the scripted classes hear `text`. */
export function spokenWav(
  text: string,
  o: { rate?: number; channels?: number; leadS?: number } = {},
): Uint8Array {
  const rate = o.rate ?? 48000;
  const channels = o.channels ?? 1;
  const lead = Math.round((o.leadS ?? 0) * rate);
  const frames = lead + text.length;
  const out = new Uint8Array(44 + frames * channels * 2);
  const view = new DataView(out.buffer);
  const tag = (at: number, s: string) => {
    for (let i = 0; i < 4; i++) out[at + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  view.setUint32(4, out.length - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * channels * 2, true);
  view.setUint16(32, channels * 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, frames * channels * 2, true);
  for (let i = 0; i < text.length; i++) {
    for (let c = 0; c < channels; c++) {
      view.setInt16(44 + ((lead + i) * channels + c) * 2, text.charCodeAt(i) * 128, true);
    }
  }
  return out;
}

/** The samples of a mono 16-bit WAV with the plain 44-byte header, which is what an audio view holds. */
export function wavSamples(bytes: Uint8Array): { sampleRate: number; samples: Float32Array } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint16(22, true) !== 1 || view.getUint16(34, true) !== 16)
    throw new Error("not mono 16-bit");
  const samples = Float32Array.from(
    { length: view.getUint32(40, true) / 2 },
    (_, i) => view.getInt16(44 + i * 2, true) / 32768,
  );
  return { sampleRate: view.getUint32(24, true), samples };
}

/** One recording for a transcriber: the speech of `text` from `startS`. */
export const spoken = (text: string, startS = 0) => ({ ...wavSamples(spokenWav(text)), startS });
