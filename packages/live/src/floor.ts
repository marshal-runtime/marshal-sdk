/**
 * Who has the floor: a voice that starts while the person is talking is not played over them. It is held until it is clear what happened. They went on and the voice
 * ended meanwhile ("mhm" in a pause of theirs): it is dropped, never played late. They stopped: it was an answer, and it is played from its start.
 *
 * Only their voice counts, so it takes two signs at once: the microphone is louder than the room's steady noise, and new words of theirs keep being written down.
 * A fan is steady, and a clatter or an echo has no words. What was said is never read, only that words came.
 *
 * It holds sound that comes over the line. A voice that arrives as a media track (WebRTC) can't be held and played later, so it passes as it is.
 */
import { AUDIBLE_RMS, rmsOf } from "./pcm.js";
import type { LiveEvent } from "./wire.js";

/** They are quiet once nothing louder than the room was heard for this long; a pause inside a sentence is mostly shorter, and an answer mostly comes later than this. */
const THEIR_PAUSE_MS = 700;
/** Loudness is taken in slices of this length, whatever the block: a syllable next to a pause is lost in 100 ms of both. */
const SLICE_MS = 20;
/** While they talk new words come at least this often (gaps of up to 1.05 s, measured 2026-12-23). Loud for longer without one is noise. */
const WORDLESS_MS = 1_300;
/** Words are written down this long after they were said, so only later ones show that they went on. */
const WORDS_LATE_MS = 500;
/** The held voice has ended. */
const VOICE_OVER_MS = 300;
/** A voice that ended this long ago is not played any more. */
const STALE_MS = 1_500;
/** A voice that follows this closely on one that was heard is the same one going on, and what the microphone hears then may be its echo. */
const SAME_VOICE_MS = 300;
/** The voice's words come a little before its sound; without a sound they are shown after this long. */
const WORDS_ALONE_MS = 1_500;
const ROOM_WINDOW_MS = 4_000;
/** Speech rises and falls, a steady noise does not: loud is this many times what the room's quietest fifth has. */
const OVER_ROOM = 3;
const LOOK_EVERY_MS = 50;

export type VoiceEvent = Extract<LiveEvent, { type: "audio" | "remote_voice" | "transcript" | "transcript_end" }>;

export interface FloorOptions {
  /** The voice's events, once they may be played and shown. */
  readonly deliver: (event: VoiceEvent) => void;
  /** What was dropped: the words, as far as they came. */
  readonly onUnheard?: (words: string) => void;
  readonly inputRate: () => number;
  readonly outputRate: () => number;
  readonly now?: () => number;
}

export class Floor {
  private readonly now: () => number;
  private room: { readonly at: number; readonly rms: number }[] = [];
  private loudAt = -Infinity;
  private wordsAt = -Infinity;
  /** Until when what was delivered is heard. */
  private heardUntil = -Infinity;
  private heldAt: number | undefined;
  private voiceAt = -Infinity;
  /** What came of a voice that is not played yet: its words before its first sound, or all of it while it is held. */
  private kept: VoiceEvent[] = [];
  private keptAt = 0;
  private opening: VoiceEvent | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private speaking = false;

  constructor(private readonly options: FloorOptions) {
    this.now = options.now ?? Date.now;
  }

  /** A block from the microphone. */
  mic(pcm: ArrayBuffer | ArrayBufferView): void {
    const at = this.now();
    const bytes = ArrayBuffer.isView(pcm) ? new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength) : new Uint8Array(pcm);
    const size = 2 * Math.round((this.options.inputRate() * SLICE_MS) / 1_000);
    const slices: { readonly at: number; readonly rms: number }[] = [];
    for (let from = 0; from < bytes.length; from += size) slices.push({ at: at - ((bytes.length - from - size) / size) * SLICE_MS, rms: rmsOf(bytes.subarray(from, from + size)) });
    this.room = [...this.room.filter((slice) => at - slice.at < ROOM_WINDOW_MS), ...slices];
    const quietest = this.room.map((slice) => slice.rms).sort((one, other) => one - other)[Math.floor(this.room.length / 5)] ?? 0;
    for (const slice of slices) if (slice.rms >= Math.max(AUDIBLE_RMS, quietest * OVER_ROOM)) this.loudAt = Math.min(at, slice.at);
  }

  /** New words of theirs were written down. */
  words(): void {
    this.wordsAt = this.now();
  }

  /** An event of the voice: delivered now, later or never. */
  voice(event: VoiceEvent): void {
    if (this.heldAt !== undefined) {
      this.kept.push(event);
      if (event.type === "audio" && rmsOf(event.pcm) >= AUDIBLE_RMS) this.voiceAt = this.now();
      return;
    }
    if (this.now() < this.heardUntil + SAME_VOICE_MS) return this.pass(event);
    switch (event.type) {
      case "remote_voice":
        if (!event.speaking) return this.pass(event);
        // Its first sound follows at once; where none does the voice plays outside this client.
        this.opening = event;
        void Promise.resolve().then(() => {
          if (this.opening !== event) return;
          this.opening = undefined;
          this.release();
          this.pass(event);
        });
        return;
      case "transcript":
      case "transcript_end":
        if (!this.kept.length) this.keptAt = this.now();
        this.kept.push(event);
        return this.look();
      case "audio": {
        // The quiet end of a voice that was dropped.
        if (rmsOf(event.pcm) < AUDIBLE_RMS) return;
        this.kept.push(...(this.opening ? [this.opening] : []), event);
        this.opening = undefined;
        this.voiceAt = this.now();
        if (!this.theyTalk()) return this.release();
        this.heldAt = this.now();
        return this.look();
      }
    }
  }

  /** The voice was cut off or its line is gone. */
  clear(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.heldAt = undefined;
    this.opening = undefined;
    this.kept = [];
    this.heardUntil = -Infinity;
  }

  private theyTalk(): boolean {
    const now = this.now();
    return now - this.loudAt < THEIR_PAUSE_MS && now - this.wordsAt < WORDLESS_MS;
  }

  private pass(event: VoiceEvent): void {
    if (event.type === "remote_voice") {
      // The end of a voice nobody heard begin.
      if (!event.speaking && !this.speaking) return;
      this.speaking = event.speaking;
    }
    if (event.type === "audio") this.heardUntil = Math.max(this.now(), this.heardUntil) + (event.pcm.byteLength / 2 / this.options.outputRate()) * 1_000;
    this.options.deliver(event);
  }

  private release(): void {
    const { kept } = this;
    clearInterval(this.timer);
    this.timer = undefined;
    this.heldAt = undefined;
    this.kept = [];
    for (const event of kept) this.pass(event);
  }

  private drop(): void {
    const said = this.kept.flatMap((event) => (event.type === "transcript" ? [event.text] : [])).join("");
    this.clear();
    this.options.onUnheard?.(said.trim());
  }

  private look(): void {
    this.timer ??= setInterval(() => this.decide(), LOOK_EVERY_MS);
  }

  private decide(): void {
    const now = this.now();
    if (this.heldAt === undefined) {
      if (now - this.keptAt >= WORDS_ALONE_MS) this.release();
      return;
    }
    const over = now - this.voiceAt >= VOICE_OVER_MS;
    const wentOn = this.wordsAt - this.heldAt >= WORDS_LATE_MS;
    if (over && wentOn) return this.drop();
    if (this.theyTalk()) return;
    if (now - this.voiceAt >= STALE_MS) this.drop();
    else this.release();
  }
}
