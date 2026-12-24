/**
 * The voice, straight through: each piece goes to the speakers as it comes, once and in order. Nothing here waits, holds, lowers or cuts it.
 *
 * Over a WebSocket gemini-live-duplex-1 sends sound without a break, silence included, and runs seconds ahead of the clock. Played whole, every word of a call came
 * 3.7 s late (median of 54 saved calls, the worst 11 s), and stayed late. Google's guide asks for a queue near 250 ms, so a queue longer than that catches up on
 * silence: 0.12 s late on the same calls, and no word is lost (a replay of when their pieces arrived, 2026-12-24). Over WebRTC the browser paces the voice, and none
 * of this runs.
 */
import { AUDIBLE_RMS, rmsOf } from "./pcm.js";

/** The first piece after a gap starts this much later, so the next one is there in time. */
const LEAD_S = 0.05;
const BEHIND_MS = 250;
/** Below this there is nothing to hear: the model's silence is nearly digital, and the soft start of a word is louder. */
const SILENT_RMS = 30;
/** Of every pause this much stays. */
const PAUSE_KEPT_MS = 200;

const msOf = (pcm: ArrayBuffer, sampleRate: number): number => (Math.floor(pcm.byteLength / 2) / sampleRate) * 1_000;

/** Whether a piece is played, given how far behind the voice is. Only silence is ever left out. */
export function createCatchUp(): (pcm: ArrayBuffer, sampleRate: number, behindMs: number) => boolean {
  let silentMs = 0;
  return (pcm, sampleRate, behindMs) => {
    silentMs = rmsOf(pcm) < SILENT_RMS ? silentMs + msOf(pcm, sampleRate) : 0;
    return silentMs <= PAUSE_KEPT_MS || behindMs <= BEHIND_MS;
  };
}

export interface VoicePlayer {
  play(pcm: ArrayBuffer, sampleRate: number): void;
  /** How long a piece that came now would wait for the ones before it. */
  behindMs(): number;
  /** Whether there is voice, not only silence, still to be heard. */
  playing(): boolean;
  /** Drops what was not heard. Only for a model that says it was interrupted (gemini-4-live), and for the end of the call. */
  flush(): void;
}

export function createVoicePlayer(context: Pick<AudioContext, "currentTime" | "destination" | "createBuffer" | "createBufferSource">): VoicePlayer {
  const keep = createCatchUp();
  const scheduled = new Set<AudioBufferSourceNode>();
  let endsAt = 0;
  let voiceUntil = 0;
  const behindMs = () => Math.max(0, endsAt - context.currentTime) * 1_000;
  return {
    behindMs,
    play(pcm, sampleRate) {
      if (pcm.byteLength < 2 || !keep(pcm, sampleRate, behindMs())) return;
      const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
      const clip = context.createBuffer(1, samples.length, sampleRate);
      clip.getChannelData(0).set(Float32Array.from(samples, (sample) => sample / 32_768));
      const node = context.createBufferSource();
      node.buffer = clip;
      node.connect(context.destination);
      const startsAt = endsAt > context.currentTime ? endsAt : context.currentTime + LEAD_S;
      node.start(startsAt);
      endsAt = startsAt + clip.duration;
      if (rmsOf(pcm) >= AUDIBLE_RMS) voiceUntil = endsAt;
      scheduled.add(node);
      node.onended = () => void scheduled.delete(node);
    },
    playing: () => voiceUntil > context.currentTime,
    flush() {
      endsAt = voiceUntil = 0;
      for (const node of scheduled) {
        node.onended = null;
        node.stop();
      }
      scheduled.clear();
    },
  };
}
