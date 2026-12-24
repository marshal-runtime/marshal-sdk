/**
 * Whether the microphone holds the owner's voice right now, while Marley's plays or not: a moment of quiet of his is made on it (hold-voice.ts), or his voice is
 * lowered (give-way.ts).
 *
 * What the microphone takes while he talks is the owner only when three things hold: it stands out of the room (a fan, a street), it is louder than what this
 * room gives back of his voice, and it does not rise and fall with his voice as an echo does. A first version asked only the echo gate, which holds a moment
 * open after each loud block, so a fan took him to silence (simulated, 2026-12-23).
 */

import { rmsOf } from "./pcm.js";

/** The least a block carries to be somebody speaking into the microphone. */
const SPEAKING_MIN_RMS = 0.015;
/** How far above the room, and above the usual echo of his voice, a block has to stand (6 dB). */
const STANDS_OUT = 2;
/** His voice this loud is one an echo can be measured on. */
const VOICE_MIN = 0.02;
/** How fast the level of his voice that is held falls, per second: the echo of a loud word that just played is still covered. */
const VOICE_FALL_PER_S = 4;
/** The room is what the microphone takes in its quieter fifth over this long: a voice has gaps, a fan has none. */
const ROOM_MS = 3_000;
const ROOM_SHARE = 0.2;
/** His echo is learned over this long, near its loudest: an echo canceller lets more through now and then. */
const ECHO_MS = 10_000;
/**
 * That time stands still once he has been quiet this long, so his echo is still known when he begins again. It runs on through a wait of his (hold-voice.ts, 2 s): when more
 * of his voice comes back than before (headphones off), he is quiet for himself again and again, and what was learned before has to go. It stands still too while a sound
 * that is not his own voice goes on: nothing can be learned under it, and with nothing known only an owner as loud as he is would be heard.
 */
const ECHO_KEPT_AFTER_MS = 3_000;
const ECHO_SHARE = 0.95;
/** The echo is not learned this soon after the owner spoke. */
const ECHO_AFTER_OWNER_MS = 600;
/** Until this many blocks taught it the echo, only a block as loud as his own voice is the owner's. */
const ECHO_BLOCKS_MIN = 15;
/** The microphone and his voice are compared over this long, at each delay up to the longest a speaker and a room add. */
const ALIKE_MS = 1_000;
const ALIKE_BLOCKS_MIN = 8;
const ECHO_DELAY_MAX_MS = 240;
/** This alike (1: they rise and fall as one), it is his own voice coming back. */
const ALIKE = 0.8;
/**
 * This far above the loudest his echo has been here (12 dB more than STANDS_OUT asks for a sound to count at all), it is no echo, however alike: two people who begin
 * to speak in the same moment rise together too, and he talked over the owner for 3 s (a real call, 2026-12-23).
 */
const NO_ECHO = 8;

/** How much of the microphone's latest sound their voice is counted in. */
export const TALK_WINDOW_MS = 1_200;
/** Shorter than this is a click or a breath. */
export const WORD_MS = 120;

/**
 * The microphone is judged in slices of this length, whatever the block: a syllable next to a pause is lost in 100 ms of both, and the few ms a block leaves over are
 * in a fan's noise loud by chance (answers came 2 to 7 s late, real calls, 2026-12-23), so they wait for the next block.
 */
const SLICE_MS = 40;

/** Cuts the microphone's blocks into slices: how loud each is (0 to 1), and the microphone's own time at its end. */
export function createMicSlices(): (pcm: Int16Array, rate: number, each: (rms: number, at: number) => void) => void {
  let slice = new Int16Array(0);
  let filled = 0;
  let at = 0;
  return (pcm, rate, each) => {
    const size = Math.round((rate * SLICE_MS) / 1_000);
    if (slice.length !== size) {
      slice = new Int16Array(size);
      filled = 0;
    }
    for (let from = 0; from < pcm.length; ) {
      const part = pcm.subarray(from, from + size - filled);
      slice.set(part, filled);
      filled += part.length;
      from += part.length;
      if (filled < size) return;
      filled = 0;
      at += SLICE_MS;
      each(rmsOf(slice) / 32_768, at);
    }
  };
}

export interface OwnerBlock {
  /** How loud this block of the microphone is (0 to 1). */
  micRms: number;
  /** How loud his voice plays now (0 to 1). */
  playedRms: number;
  /** The microphone's own time in ms: how much sound it took so far, not when the page got to it. */
  at: number;
}

export interface OwnerHeard {
  /** This block is the owner's voice. */
  owner: boolean;
  /** How much of the last TALK_WINDOW_MS was. */
  spokeMs: number;
  /** How long ago it last was. */
  quietMs: number;
}

const shareOf = (values: readonly number[], share: number): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))] ?? 0;
};

/** How alike two levels move, -1 to 1. */
function alike(a: readonly number[], b: readonly number[]): number {
  const mean = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  const [meanA, meanB] = [mean(a), mean(b)];
  let [ab, aa, bb] = [0, 0, 0];
  for (const [i, value] of a.entries()) {
    const [x, y] = [value - meanA, b[i]! - meanB];
    ab += x * y;
    aa += x * x;
    bb += y * y;
  }
  return aa > 0 && bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
}

/** Hands back what each block of the microphone says of the owner. */
export function createOwnerVoice(): (block: OwnerBlock) => OwnerHeard {
  let blocks: { at: number; mic: number; played: number; owner: boolean }[] = [];
  let echoes: { at: number; share: number }[] = [];
  /** The time his echo is learned over. */
  let echoClock = 0;
  let voiceAt = Number.NEGATIVE_INFINITY;
  let voiceLevel = 0;
  let last = 0;
  let ownerAt = Number.NEGATIVE_INFINITY;
  /** The last block taken for the owner that does not rise and fall as his voice does. */
  let notHisAt = Number.NEGATIVE_INFINITY;

  /** Whether the last second of the microphone is his own voice coming back. */
  const isEcho = (at: number): boolean => {
    const recent = blocks.filter((block) => at - block.at < ALIKE_MS);
    if (recent.length < ALIKE_BLOCKS_MIN) return false;
    const first = blocks.length - recent.length;
    const step = Math.max(1, recent[1]!.at - recent[0]!.at);
    const mic = recent.map((block) => block.mic);
    for (let delay = 0; delay * step <= ECHO_DELAY_MAX_MS && delay <= first; delay++)
      if (alike(mic, blocks.slice(first - delay, blocks.length - delay).map((block) => block.played)) >= ALIKE) return true;
    return false;
  };

  return ({ micRms, playedRms, at }) => {
    voiceLevel = Math.max(playedRms, voiceLevel * Math.exp((-VOICE_FALL_PER_S * Math.max(0, at - last)) / 1000));
    if (at - voiceAt < ECHO_KEPT_AFTER_MS && at - notHisAt > ECHO_AFTER_OWNER_MS) echoClock += at - last;
    if (voiceLevel >= VOICE_MIN) voiceAt = at;
    last = at;
    const block = { at, mic: micRms, played: playedRms, owner: false };
    blocks = [...blocks.filter((past) => at - past.at < ROOM_MS), block];
    const echo = echoes.length < ECHO_BLOCKS_MIN ? 1 / STANDS_OUT : shareOf(echoes.map((past) => past.share), ECHO_SHARE);
    const roomRms = shareOf(blocks.map((past) => past.mic), ROOM_SHARE);
    const loud = micRms >= Math.max(SPEAKING_MIN_RMS, STANDS_OUT * roomRms, STANDS_OUT * echo * voiceLevel);
    const noEcho = echoes.length >= ECHO_BLOCKS_MIN && micRms >= NO_ECHO * echo * voiceLevel;
    const likeHis = loud && isEcho(at);
    block.owner = loud && (noEcho || !likeHis);
    if (block.owner) ownerAt = at;
    if (block.owner && !likeHis) notHisAt = at;
    // The room's own sound is no echo of him, and neither are the quieter moments inside what the owner says.
    if (at - ownerAt > ECHO_AFTER_OWNER_MS && voiceLevel >= VOICE_MIN) echoes.push({ at: echoClock, share: Math.max(0, micRms - roomRms) / voiceLevel });
    echoes = echoes.filter((past) => echoClock - past.at < ECHO_MS);
    const step = blocks.length > 1 ? at - blocks.at(-2)!.at : 0;
    return { owner: block.owner, spokeMs: blocks.filter((past) => past.owner && at - past.at < TALK_WINDOW_MS).length * step, quietMs: at - ownerAt };
  };
}
