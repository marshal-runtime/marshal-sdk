/** Sound as the Live models take and give it: 16-bit little-endian mono PCM, base64 on the wire. */
export function bytesFromBase64(data: string): ArrayBuffer {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes.buffer;
}

export function base64FromBytes(data: ArrayBuffer | ArrayBufferView): string {
  const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

export function rmsOf(data: ArrayBuffer | ArrayBufferView): number {
  const view = ArrayBuffer.isView(data) ? new DataView(data.buffer, data.byteOffset, data.byteLength) : new DataView(data);
  const samples = Math.floor(view.byteLength / 2);
  if (samples === 0) return 0;
  let sum = 0;
  let counted = 0;
  for (let at = 0; at < samples; at += 4) {
    const value = view.getInt16(at * 2, true);
    sum += value * value;
    counted += 1;
  }
  return Math.sqrt(sum / counted);
}

/** gemini-live-duplex-1 streams sound without a break, silence between words included. */
export const AUDIBLE_RMS = 250;
const HANG_MS = 700;

/** A Duplex voice is one stream in step with the microphone. More of it than this waiting to be played is late. */
export const VOICE_WAITS_MS = 250;

/**
 * What of a Duplex voice still waits to be played: while more than VOICE_WAITS_MS of it does, the silence between its words goes, oldest first, until it has caught
 * up. Its words all stay, in order, so a long sentence that came at once is late until its next pause. (Google's Duplex guide: play what comes, never cut it.)
 */
export function catchUp<Piece extends { readonly rms: number; readonly ms: number }>(waiting: readonly Piece[]): Piece[] {
  let waitMs = waiting.reduce((sum, { ms }) => sum + ms, 0);
  return waiting.filter(({ rms, ms }) => {
    if (waitMs <= VOICE_WAITS_MS || rms >= AUDIBLE_RMS) return true;
    waitMs -= ms;
    return false;
  });
}

/** True for a block that is part of speech: loud enough, or within HANG_MS of one that was (a pause inside a sentence). */
export function createSpeechGate(now: () => number = Date.now): (pcm: ArrayBuffer | ArrayBufferView) => boolean {
  let lastAudible = -Infinity;
  return (pcm) => {
    if (pcm.byteLength < 2) return false;
    const at = now();
    if (rmsOf(pcm) >= AUDIBLE_RMS) lastAudible = at;
    return at - lastAudible < HANG_MS;
  };
}
