/**
 * The last of what the person said, for a line that comes up after the one before it dropped: they talk on while it is down, and no line would have those words.
 * Each block is marked as silent or not against the room it was taken in, so what is given late can catch up in their pauses, with a fan running too.
 */
import { AUDIBLE_RMS, rmsOf } from "./pcm.js";

export interface MicBlock {
  readonly pcm: ArrayBuffer;
  readonly at: number;
  readonly silent: boolean;
}

/** Older words than this belong to a talk that has moved on. */
const KEPT_MS = 15_000;
/**
 * The room is what the microphone takes in its quietest tenth over this many blocks (10 s): a voice has gaps, a fan has none. Over 3 s a sentence without a breath passed
 * for the room, and its words would have been left out; a fan that has just begun only makes the late words late for longer.
 */
const ROOM_BLOCKS = 250;
const ROOM_SHARE = 0.1;
/** This far above the room somebody speaks (6 dB). */
const STANDS_OUT = 2;
/** A word begins more quietly than it goes on. */
const ONSET_BLOCKS = 2;

export class MicTail {
  private blocks: MicBlock[] = [];
  private levels: number[] = [];

  add(taken: Int16Array): MicBlock {
    const at = Date.now();
    const level = rmsOf(taken);
    this.levels = [...this.levels.slice(1 - ROOM_BLOCKS), level];
    const room = this.levels.toSorted((a, b) => a - b)[Math.floor(this.levels.length * ROOM_SHARE)] ?? 0;
    const block = { pcm: taken.slice().buffer, at, silent: level < Math.max(AUDIBLE_RMS, STANDS_OUT * room) };
    this.blocks.push(block);
    while (this.blocks[0] && at - this.blocks[0].at > KEPT_MS) this.blocks.shift();
    return block;
  }

  /** What they said since then, from just before the first word; nothing when they were quiet. */
  since(at: number): readonly MicBlock[] {
    const after = this.blocks.filter((block) => block.at > at);
    const first = after.findIndex(({ silent }) => !silent);
    return first < 0 ? [] : after.slice(Math.max(0, first - ONSET_BLOCKS));
  }

  clear(): void {
    this.blocks = [];
  }
}
