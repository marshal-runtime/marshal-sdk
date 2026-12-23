/**
 * When the person was last heard at the microphone, for what waits until they have spoken and been answered (moments.ts). Their words are written down only after they
 * said them, on a Bidi line sometimes after all of them: by those alone news went out while they asked something, and was told in place of the answer (a real call,
 * 2026-12-23). It goes by loudness, so a sound that goes on with no words at all is let go in the end.
 */

import { PERSON_WAITS_MS } from "./moments.js";
import { createMicSlices, createOwnerVoice, WORD_MS } from "./owner-voice.js";

/** This much quiet ends a sound. */
const SOUND_OVER_MS = 2_000;

export class PersonVoice {
  /** When they were last heard; 0: not yet. */
  at = 0;
  private readonly slices = createMicSlices();
  private readonly voice = createOwnerVoice();
  private from = 0;
  private wordsAt = 0;
  private noise = false;

  /** A block from the microphone; `agentSounds`: the agent's voice plays, so some of it may be coming back. */
  mic(pcm: Int16Array, rate: number, agentSounds: boolean): void {
    const now = Date.now();
    this.slices(pcm, rate, (micRms, at) => {
      const { owner, spokeMs, quietMs } = this.voice({ micRms, playedRms: agentSounds ? 1 : 0, at });
      if (quietMs >= SOUND_OVER_MS) this.noise = false;
      if (!owner || this.noise || spokeMs < WORD_MS) return;
      if (now - this.at >= SOUND_OVER_MS) this.from = now;
      this.noise = now - Math.max(this.from, this.wordsAt) >= PERSON_WAITS_MS;
      if (!this.noise) this.at = now;
    });
  }

  /** Words of theirs were written down. */
  words(): void {
    this.wordsAt = Date.now();
    this.noise = false;
  }
}
