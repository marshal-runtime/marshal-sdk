/**
 * Acting while the person is still talking. A Live model hears a sentence as it is said but calls its tool seconds after it ends (measured 2026-12-22:
 * gemini-live-duplex-1 4.3-5.6 s, gemini-4-live 2.7-3.0 s after the last word). Its transcript, though, arrives a few hundred milliseconds behind the voice. So
 * every new piece of what the person says goes, with the screen as it is, to one fast decision, and a step that is already clear is done at once. The
 * voice model keeps the talk; when its own tool call comes, the hands see the step in their history and answer that it is done.
 *
 * A step that submits, sends, buys, deletes or publishes is never done on half a sentence: it waits for the end of the words and the host's gate.
 */
import type { StepAnswer } from "./decide.js";
import { CHANGES_FROM, type Hands } from "./hands.js";

export interface ReflexOptions {
  readonly hands: Hands;
  /** Surer than a goal's step has to be: nobody asked for this press in a tool call. */
  readonly minConfidence?: number;
  /** How long after the last word the words count as finished. */
  readonly finishedAfterMs?: number;
  readonly onDecision?: (answer: StepAnswer, words: string, finished: boolean) => void;
  /** A decision that failed; the voice model's own tool call still does the step. */
  readonly onProblem?: (error: unknown) => void;
}

const MIN_CONFIDENCE = 0.6;
const FINISHED_AFTER_MS = 650;
const MAX_STEPS = 6;

export class Reflex {
  private words = "";
  private done: string[] = [];
  private version = 0;
  private finished = false;
  private busy = false;
  private deciding: AbortController | undefined;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private off = false;
  /** A step that only waited for the end of the words: done without deciding again when no word was added and the screen is the same. */
  private held: { words: string; screen: string; answer: StepAnswer } | undefined;

  constructor(private readonly options: ReflexOptions) {}

  /** Another piece of what the person is saying. */
  hear(piece: string): void {
    if (this.off || !piece) return;
    if (this.finished) this.begin();
    this.words += piece;
    this.version += 1;
    // A decision under way is left to finish: a step that was clear from fewer words is still what they asked for, and dropping it on every new word
    // would mean nothing is done until they stop talking.
    clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      this.finished = true;
      this.version += 1;
      void this.pump();
    }, this.options.finishedAfterMs ?? FINISHED_AFTER_MS);
    void this.pump();
  }

  /** The voice model answered or took the work over: what was said is dealt with. */
  begin(): void {
    clearTimeout(this.endTimer);
    this.words = "";
    this.held = undefined;
    this.done = [];
    this.finished = false;
    this.version += 1;
    this.deciding?.abort();
  }

  stop(): void {
    this.off = true;
    this.begin();
  }

  private async pump(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    const { hands } = this.options;
    try {
      let seen = -1;
      while (!this.off && seen !== this.version && this.words.trim() && this.done.length < MAX_STEPS) {
        seen = this.version;
        const words = this.words;
        const finished = this.finished;
        const acted = await hands.exclusive(async () => {
          if (await hands.yieldToPerson()) return false;
          const look = await hands.options.driver.look();
          const deciding = new AbortController();
          this.deciding = deciding;
          if (seen !== this.version) return false;
          const screen = JSON.stringify([look.url, look.controls]);
          const held = finished && this.held?.words === words && this.held.screen === screen ? this.held.answer : undefined;
          this.held = undefined;
          let answer: StepAnswer;
          try {
            answer = held ?? await hands.options.decide({ from: "heard", words, finished, done: this.done, values: [], look }, deciding.signal);
          } catch (error) {
            if (!deciding.signal.aborted) this.options.onProblem?.(error);
            return false;
          }
          this.options.onDecision?.(answer, words, finished);
          if (answer.next !== "act" || !answer.step || answer.confidence < (this.options.minConfidence ?? MIN_CONFIDENCE)) return false;
          if (answer.changes >= CHANGES_FROM && !finished) {
            this.held = { words, screen, answer };
            return false;
          }
          const outcome = await hands.perform(answer, look, words, "heard", undefined, deciding.signal);
          if (outcome !== "acted") return false;
          this.done.push(hands.history[hands.history.length - 1]?.did ?? "");
          return true;
        });
        // One step done: the same words may ask for another.
        if (acted) seen = -1;
      }
    } finally {
      this.busy = false;
    }
  }
}
