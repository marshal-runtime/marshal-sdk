/**
 * The voice on its way to the speakers, the same for a page and for a platform with speakers of its own: each piece once, in order, handed on as it comes and at most
 * a quarter second ahead. A Duplex voice (`realtime`) runs ahead of the clock over a WebSocket, silence included; what piles up of it loses the inside of its pauses
 * and no word (pcm.ts catchUp). Over WebRTC the browser plays the voice, and none of this runs.
 */
import { AUDIBLE_RMS, catchUp, rmsOf } from "./pcm.js";

/** The first piece after a gap starts this much later, so the next one is there in time. */
const LEAD_MS = 50;
const AHEAD_MS = 250;

export interface VoiceOutput {
  /** The clock of the speakers, in milliseconds. */
  now(): number;
  start(pcm: ArrayBuffer, sampleRate: number, at: number): void;
  /** Drops what was started and not heard. */
  drop(): void;
}

export interface VoicePlayer {
  /** `silent`: where the caller knows better than the loudness line of Google's voice (a microphone in a room). */
  play(pcm: ArrayBuffer, sampleRate: number, realtime?: boolean, silent?: boolean): void;
  /** How long a piece that came now would wait for the ones before it. */
  behindMs(): number;
  /** Whether there is voice, not only silence, still to be heard. */
  playing(): boolean;
  /** Drops what was not heard. Only for a model that says it was interrupted (gemini-4-live), and for the end of the call. */
  flush(): void;
}

interface Piece {
  readonly pcm: ArrayBuffer;
  readonly sampleRate: number;
  readonly silent: boolean;
  readonly ms: number;
}

export function createVoicePlayer(output: VoiceOutput): VoicePlayer {
  let waiting: Piece[] = [];
  let endsAt = 0;
  let voiceUntil = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pump = () => {
    clearTimeout(timer);
    while (waiting.length && endsAt - output.now() <= AHEAD_MS) {
      const piece = waiting.shift()!;
      const at = endsAt > output.now() ? endsAt : output.now() + LEAD_MS;
      output.start(piece.pcm, piece.sampleRate, at);
      endsAt = at + piece.ms;
      if (!piece.silent) voiceUntil = endsAt;
    }
    if (waiting.length) timer = setTimeout(pump, Math.max(20, endsAt - output.now() - AHEAD_MS));
  };
  return {
    play(pcm, sampleRate, realtime = false, silent = rmsOf(pcm) < AUDIBLE_RMS) {
      if (pcm.byteLength < 2) return;
      waiting.push({ pcm, sampleRate, silent, ms: (Math.floor(pcm.byteLength / 2) / sampleRate) * 1_000 });
      pump();
      if (realtime) waiting = catchUp(waiting);
    },
    behindMs: () => Math.max(0, endsAt - output.now()) + waiting.reduce((sum, { ms }) => sum + ms, 0),
    playing: () => voiceUntil > output.now() || waiting.some(({ silent }) => !silent),
    flush() {
      clearTimeout(timer);
      waiting = [];
      endsAt = voiceUntil = 0;
      output.drop();
    },
  };
}
