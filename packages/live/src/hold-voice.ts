/**
 * Marley's voice while the owner speaks, on a call whose sound is queued on this page (a WebSocket). Any speech of theirs, a "yeah" included, and he is quiet at
 * once and listens; he speaks again only once they have been quiet for a while (Omer, 2026-12-23). The model (gemini-live-duplex-1) does neither: it talks on over
 * them for a second and more, begins to speak in 22 of 48 pauses they make, and says "Mhm" as they talk; no wording and no setting of it changed that
 * (measured 2026-12-23). So the page holds his sound: what he says into their words is not played.
 *
 * What he does after that depends on how much they said. A short word and then quiet: he goes on from the very place he stopped. More than that: what he was
 * saying, and what he said into the middle of theirs, is dropped, and what he says to all of it is played.
 *
 * A sound is taken for theirs at once, but not for long: while they speak, new words of theirs keep being written down. A clatter has none, so he goes on, and until
 * it has been quiet for a while only new words show that they speak. On loudness alone a clatter held back every answer (12 of 12 in real calls, 2026-12-23).
 * And only a sound with words drops anything he says: a cough or a laugh makes him wait, a click of the mouse not even that. What was said is never read, only that it was.
 *
 * It holds sound that comes over the line. A voice that arrives as a media track (WebRTC) can't be held and played later, so it passes as it is.
 */

import { rmsOf } from "./pcm.js";
import type { LiveEvent } from "./wire.js";
import { createMicSlices, createOwnerVoice, WORD_MS, type OwnerBlock } from "./owner-voice.js";

/**
 * He waits for this much quiet of theirs. The model itself begins about 1.2 s into any quiet, a finished sentence and a pause to think alike, so this is what tells
 * the two apart: on Marley's signed-in call he began in 16 of 48 pauses at 1.5 s and in 8 of 48 at 2 s (all of them 2.5 s long). The price is an answer 0.9 s later.
 */
export const WAITS_MS = 2_000;
/**
 * What a judge of their words says about the quiet (turn-over.ts): from this sure on they have finished, and the agent begins about when the model would by itself;
 * under MID_BELOW they stopped in the middle of a thought, and it waits longer than WAITS_MS. In between ("yeah") it stays WAITS_MS, as it does without an answer.
 */
const DONE_FROM = 0.8;
const MID_BELOW = 0.2;
export const DONE_WAITS_MS = 900;
export const MID_WAITS_MS = 3_200;
export const waitFor = (done: number): number => (done >= DONE_FROM ? DONE_WAITS_MS : done < MID_BELOW ? MID_WAITS_MS : WAITS_MS);
/** Less voice than this in all was a short word ("yeah", "right"), not something he has to answer. */
export const SHORT_WORD_MS = 480;
/** What he began this little before their last sound ended is an answer to all they said. */
export const BEGAN_WITH_MS = 400;
/** A quiet this long inside his sound is between two of his phrases. */
const PHRASE_GAP_MS = 200;
/** His sound this quiet is none. */
const HIS_QUIET_RMS = 0.003;
/**
 * He went on this long into one sound of the microphone: it is the room (a television, a street), and he plays on until it stops. Into what an owner said he has
 * gone on for up to 5.2 s (real calls, 2026-12-23), and at 5 s he was let go while they were still finishing.
 */
export const ROOM_AFTER_MS = 8_000;
/** The room's sound has stopped once it was quiet this long. */
const ROOM_OVER_MS = 700;
/** While they talk new words come at least this often (gaps of up to 1.05 s, measured 2026-12-23), and the first ones sooner after their first sound. */
export const WORDLESS_MS = 1_600;
/** Sounds further apart than this are not one: after a pause of theirs the wait for words begins again. */
const SOUND_GAP_MS = 700;
/** Single sounds that keep coming without a word for this long are not them either. */
export const WORDLESS_AT_MOST_MS = 3_000;
/** Words are written down about this long after they were said. */
const WORDS_LATE_MS = 500;
/** Words of his that come this close together are one stretch of his. */
const HIS_STRETCH_GAP_MS = 1_000;

/** A piece of his sound: how loud it is, how long, when it came. */
export interface HisSound {
  pcm: ArrayBuffer;
  rms: number;
  ms: number;
  at: number;
}

/** One stretch of the owner's sound while he is held: `ms` of voice in it, `written` once words came for it. */
interface TheirSound {
  readonly from: number;
  to: number;
  ms: number;
  written: boolean;
}

/** What of the sound held he still says once the owner is quiet: `saidMs` is how much they said, `ownerAt` when they last said something. */
export function stillToSay(held: readonly HisSound[], { saidMs, ownerAt }: { saidMs: number; ownerAt: number }): HisSound[] {
  if (saidMs < SHORT_WORD_MS) return [...held];
  const after = held.findIndex((piece) => piece.at > ownerAt);
  if (after < 0) return [];
  /** Whether a new phrase of his starts at this piece: the first of all, or one after a quiet of his. */
  const begins = (index: number): boolean => {
    if (index === 0) return true;
    if (held[index]!.at - held[index - 1]!.at > PHRASE_GAP_MS) return true;
    let quiet = 0;
    for (let i = index - 1; i >= 0 && held[i]!.rms < HIS_QUIET_RMS; i--) quiet += held[i]!.ms;
    return held[index]!.rms >= HIS_QUIET_RMS && quiet >= PHRASE_GAP_MS;
  };
  let began = after;
  while (!begins(began)) began -= 1;
  if (ownerAt - held[began]!.at <= BEGAN_WITH_MS) return held.slice(began);
  // He was in the middle of a phrase as they ended: from his next one on, or from there when he makes no pause.
  const next = held.findIndex((_, index) => index >= after && begins(index));
  return held.slice(next < 0 ? after : next);
}

export interface VoiceHold {
  /** A block of the microphone, at `now` on the page's clock. True: the owner is speaking, and his sound is held from here, or for as long again. */
  heard(block: OwnerBlock, now: number): boolean;
  /** New words of theirs were written down. */
  words(now: number): void;
  /** The sound that holds him has gone on without words of theirs: it is not them, and he goes on. True once. */
  wordless(now: number): boolean;
  /** A piece of his came. True: he has gone on so long into this sound that it is the room's, and he plays on. */
  arrived(piece: HisSound): boolean;
  /** While they still speak: what may yet be said. The rest will not be, whatever they do. */
  mayStill(held: readonly HisSound[], now: number): HisSound[];
  /** False while a sound is under way that is too short yet to be them: whether they speak again is known in a moment, and until then he does not begin. */
  mayBegin(now: number): boolean;
  /** While he is held: when this hold began, and when they last sounded. */
  now(): { readonly since: number; readonly ownerAt: number } | null;
  /** They have been quiet long enough: hands back what he still says. */
  over(held: readonly HisSound[]): HisSound[];
}

export function createVoiceHold(): VoiceHold {
  const ownerVoice = createOwnerVoice();
  let holding = false;
  /** What sounded like them since he is held, oldest first: whether it was is known once words are written for it. */
  let sounds: TheirSound[] = [];
  let ownerAt = 0;
  /** When anything last sounded like them, a click included. */
  let soundAt = 0;
  let blockAt = 0;
  let room = false;
  let heldFrom = 0;
  /** Sounds that began since words were last written: one is them speaking again after a pause, more than one are knocks. */
  let begun = 0;
  let wordsAt = Number.NEGATIVE_INFINITY;
  /** Sounds here have no words: until it has been quiet for a while, only new words show that they speak. */
  let noise = false;
  let stretch: { from: number; last: number } | null = null;
  /** How much they said, and when they last said something: a cough, a laugh or a click makes him wait, and drops nothing of his. */
  const said = () => {
    const written = sounds.filter((sound) => sound.written);
    return { saidMs: written.reduce((sum, { ms }) => sum + ms, 0), ownerAt: written.at(-1)?.to ?? 0 };
  };
  return {
    heard(block, now) {
      const { owner, spokeMs, quietMs } = ownerVoice(block);
      const step = block.at - blockAt;
      blockAt = block.at;
      if (room && quietMs > ROOM_OVER_MS) room = false;
      if (noise && quietMs >= WAITS_MS) noise = false;
      if (!owner || room || noise) return false;
      if (!holding) {
        if (spokeMs < WORD_MS) return false;
        holding = true;
        heldFrom = now;
        begun = 1;
        stretch = null;
        sounds = [{ from: now, to: now, ms: spokeMs - step, written: false }];
      } else if (now - soundAt > SOUND_GAP_MS) sounds.push({ from: now, to: now, ms: 0, written: false });
      soundAt = now;
      const sound = sounds.at(-1);
      if (sound) {
        sound.ms += step;
        sound.to = now;
        // A click in their quiet is not them speaking again: he waits no longer for it.
        if (sound.ms < WORD_MS) return false;
        if (sounds.length > 1 && sound.ms - step < WORD_MS) begun += 1;
      }
      ownerAt = now;
      return true;
    },
    words(now) {
      wordsAt = now;
      begun = 0;
      noise = false;
      // They are for what was said a moment ago: a cough that began since is not what they say.
      const sound = sounds.findLast(({ from, ms }) => ms >= WORD_MS && from <= now - WORDS_LATE_MS) ?? sounds[0];
      if (sound) sound.written = true;
    },
    wordless(now) {
      if (!holding || now - ownerAt > SOUND_GAP_MS) return false;
      const oneSound = now - (sounds.at(-1)?.from ?? now) >= WORDLESS_MS && now - wordsAt >= WORDLESS_MS;
      if (!oneSound && (begun < 2 || now - Math.max(heldFrom, wordsAt) < WORDLESS_AT_MOST_MS)) return false;
      noise = true;
      // What they said ended with their last words; the sound since then was not theirs.
      const last = sounds.findLast(({ written }) => written);
      if (last) last.to = Math.min(last.to, wordsAt - WORDS_LATE_MS);
      return true;
    },
    arrived({ rms, at: now }) {
      if (!holding || rms < HIS_QUIET_RMS) return false;
      stretch = stretch && now - stretch.last <= HIS_STRETCH_GAP_MS ? { from: stretch.from, last: now } : { from: now, last: now };
      if (stretch.last - stretch.from < ROOM_AFTER_MS) return false;
      room = true;
      holding = false;
      return true;
    },
    mayBegin(now) {
      return now - soundAt >= WORD_MS || (sounds.at(-1)?.ms ?? WORD_MS) >= WORD_MS;
    },
    now() {
      return holding ? { since: heldFrom, ownerAt } : null;
    },
    mayStill(held, now) {
      const { saidMs, ownerAt: lastSaid } = said();
      return holding ? stillToSay(held, { saidMs, ownerAt: Math.min(lastSaid, now - WORDS_LATE_MS) }) : [...held];
    },
    over(held) {
      holding = false;
      const left = stillToSay(held, said());
      sounds = [];
      // They have waited long enough: the quiet he would have begun with is not played.
      const words = left.findIndex((piece) => piece.rms >= HIS_QUIET_RMS);
      return words < 0 ? [] : left.slice(words);
    },
  };
}

/** How much of his sound is handed on ahead of the speakers: what is further ahead can still be held. */
const AHEAD_MS = 250;
/** While it is not clear yet whether they speak again, it is looked at this often. */
const LOOK_AGAIN_MS = 40;
/** His words come this long before their sound. */
const WORDS_EARLY_MS = 230;
/** Words shown longer ago than this belong to sound that has played. */
const WORDS_KEPT_MS = 1_000;

export type VoiceEvent = Extract<LiveEvent, { type: "audio" | "transcript" | "transcript_end" }>;

export interface HeldVoiceOptions {
  /** His sound when it is about to play, and his words. While he is held both wait here. */
  readonly deliver: (event: VoiceEvent) => void;
  /** Silences what was delivered and has not played. */
  readonly flush: () => void;
  /** What they did not hear: its words as far as they came, and how long it was. */
  readonly onUnheard?: (words: string, ms: number) => void;
  readonly inputRate: () => number;
  readonly outputRate: () => number;
}

/** His voice on its way to the speakers of any call, held as createVoiceHold says: it keeps the queue, and takes back what has not played. */
export class HeldVoice {
  private hold = createVoiceHold();
  private pending: HisSound[] = [];
  private out: { readonly piece: HisSound; readonly from: number; readonly to: number }[] = [];
  private playAt = 0;
  private pumpTimer: ReturnType<typeof setTimeout> | undefined;
  private heldTimer: ReturnType<typeof setTimeout> | undefined;
  /** His words since he is held, and the latest before: they belong to sound that was taken back. */
  private words: { readonly event: VoiceEvent; readonly at: number; readonly shown: boolean }[] = [];
  private slices = createMicSlices();

  constructor(private readonly options: HeldVoiceOptions) {}

  /** A block from the microphone. */
  mic(pcm: Int16Array): void {
    const now = Date.now();
    this.slices(pcm, this.options.inputRate(), (micRms, at) => {
      const playedRms = this.out.find((sound) => sound.from <= now && now < sound.to)?.piece.rms ?? 0;
      if (this.hold.heard({ micRms, playedRms, at }, now)) this.holdBack();
    });
    if (this.heldTimer !== undefined && this.hold.wordless(now)) this.goOn();
  }

  /** New words of theirs were written down. */
  heardWords(): void {
    const now = Date.now();
    this.hold.words(now);
    // He is told at once: a note that waits until they are done comes after he has begun to answer.
    if (this.heldTimer !== undefined) this.leave(this.hold.mayStill(this.pending, now));
  }

  /** While he is held: when that began, and how long they have been quiet. */
  held(): { readonly since: number; readonly quietMs: number } | null {
    const now = this.heldTimer === undefined ? null : this.hold.now();
    return now && { since: now.since, quietMs: Date.now() - now.ownerAt };
  }

  /** How sure it is that they have finished, for the hold that began at `since`: it sets how much of their quiet he still waits (waitFor). */
  personDone(done: number, since: number): void {
    const held = this.held();
    if (held?.since === since) this.waitMore(Math.max(0, waitFor(done) - held.quietMs));
  }

  /** What comes of his voice over the line. */
  voice(event: VoiceEvent): void {
    const at = Date.now();
    const held = this.heldTimer !== undefined;
    if (event.type !== "audio") {
      this.words = [...this.words.filter((word) => !word.shown || at - word.at < WORDS_KEPT_MS), { event, at, shown: !held }];
      if (!held) this.options.deliver(event);
      return;
    }
    const piece = { pcm: event.pcm, rms: rmsOf(event.pcm) / 32_768, ms: (event.pcm.byteLength / 2 / this.options.outputRate()) * 1_000, at };
    this.pending.push(piece);
    if (held && this.hold.arrived(piece)) this.goOn(this.pending);
    else this.pump();
  }

  /** The line cut him off, or is gone. */
  flush(): void {
    clearTimeout(this.pumpTimer);
    this.pending = [];
    this.words = [];
    this.takeBack();
  }

  playing(): boolean {
    return this.pending.length > 0 || this.out.some((sound) => sound.to > Date.now());
  }

  stop(): void {
    clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    this.hold = createVoiceHold();
    this.slices = createMicSlices();
    this.flush();
  }

  private pump(): void {
    clearTimeout(this.pumpTimer);
    if (this.heldTimer !== undefined) return;
    const now = Date.now();
    this.out = this.out.filter((sound) => sound.to > now);
    this.playAt = Math.max(this.playAt, now);
    for (let piece = this.pending[0]; piece && this.playAt - now <= AHEAD_MS; piece = this.pending[0]) {
      this.pending.shift();
      this.out.push({ piece, from: this.playAt, to: this.playAt + piece.ms });
      this.playAt += piece.ms;
      this.options.deliver({ type: "audio", pcm: piece.pcm });
    }
    if (this.pending.length > 0) this.pumpTimer = setTimeout(() => this.pump(), Math.max(20, this.playAt - now - AHEAD_MS));
  }

  private takeBack(): HisSound[] {
    const now = Date.now();
    const left = this.out.filter((sound) => sound.to > now).map((sound) => sound.piece);
    this.out = [];
    this.playAt = 0;
    this.options.flush();
    return left;
  }

  private holdBack(): void {
    if (this.heldTimer === undefined) {
      clearTimeout(this.pumpTimer);
      this.pending = [...this.takeBack(), ...this.pending];
    }
    // By the clock: a microphone that stops, or is muted, lets him go on as well.
    this.waitMore(WAITS_MS);
  }

  private waitMore(ms: number): void {
    clearTimeout(this.heldTimer);
    this.heldTimer = setTimeout(() => (this.hold.mayBegin(Date.now()) ? this.goOn() : this.waitMore(LOOK_AGAIN_MS)), ms);
  }

  private goOn(left = this.hold.over(this.pending)): void {
    clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    this.leave(left);
    const { words } = this;
    this.words = [];
    for (const { event, shown } of words) if (!shown) this.options.deliver(event);
    this.pump();
  }

  /** Only this is left to say. The rest is dropped with its words, and he is told. */
  private leave(left: HisSound[]): void {
    const kept = new Set(left);
    const dropped = this.pending.filter((piece) => !kept.has(piece) && piece.rms >= HIS_QUIET_RMS);
    this.pending = left;
    if (dropped.length === 0) return;
    // Each word belongs to the sound that came nearest to when it was due.
    const near = (pieces: readonly HisSound[], at: number) => pieces.reduce((best, piece) => Math.min(best, Math.abs(piece.at - at - WORDS_EARLY_MS)), Infinity);
    const lost = this.words.filter(({ at, shown }) => near(dropped, at) < near(left, at) && near(dropped, at) <= (shown ? WORDS_EARLY_MS / 2 : WORDS_KEPT_MS));
    this.words = this.words.filter((word) => !lost.includes(word));
    const said = lost.map(({ event }) => (event.type === "transcript" ? event.text : "")).join("").trim();
    this.options.onUnheard?.(said, dropped.reduce((sum, { ms }) => sum + ms, 0));
  }
}
