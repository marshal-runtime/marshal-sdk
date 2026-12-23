/**
 * Asks whether the person has finished, once they have gone quiet while the agent's voice is held (hold-voice.ts). A finished sentence and a pause to think are the
 * same quiet, so without this the wait is the same for both; their words tell the two apart. The answer is a judgement of the host's own (a fast decision model):
 * nothing here reads the words. Without an answer the voice waits as long as it did.
 */

/** How sure it is that they have finished, from 0 to 1; null when there is no answer. `before`: what the agent said last, which a short answer completes. */
export type AskTurnOver = (said: string, before: string) => Promise<number | null>;

/** They have to be quiet this long before it is worth asking. */
const QUIET_MS = 200;
const BEFORE_KEPT = 400;

export interface TurnOverOptions {
  readonly held: () => { readonly since: number; readonly quietMs: number } | null;
  readonly personDone: (done: number, since: number) => void;
  readonly ask: AskTurnOver;
  readonly onProblem?: (error: unknown) => void;
}

export class TurnOver {
  private stretches = new Map<string, string>();
  private since = 0;
  private agent = "";
  private before = "";
  private asked = "";
  private asking = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly options: TurnOverOptions) {}

  /** Words of theirs were written down: another piece, or, with an id, all of that stretch so far. */
  heard(text: string, id?: string): void {
    const held = this.options.held();
    if (held && held.since !== this.since) {
      this.since = held.since;
      this.stretches.clear();
      this.asked = "";
      this.before = this.agent;
      this.agent = "";
    }
    this.stretches.set(id ?? "", id === undefined ? (this.stretches.get("") ?? "") + text : text);
    this.consider();
  }

  /** Words of the agent's that they heard. */
  said(text: string): void {
    this.agent = (this.agent + text).slice(-BEFORE_KEPT);
  }

  close(): void {
    clearTimeout(this.timer);
  }

  private theirs(): string {
    return [...this.stretches.values()].join(" ").trim();
  }

  private consider(): void {
    clearTimeout(this.timer);
    const held = this.options.held();
    if (!held || this.asking) return;
    if (held.quietMs < QUIET_MS) {
      this.timer = setTimeout(() => this.consider(), QUIET_MS - held.quietMs);
      return;
    }
    const words = this.theirs();
    if (!words || words === this.asked) return;
    this.asked = words;
    this.asking = true;
    void this.judge(words).then((done) => {
      this.asking = false;
      // More of their words came while it was asked: that answer is about a part of them.
      if (this.theirs() !== words) return this.consider();
      if (done !== null) this.options.personDone(done, held.since);
    });
  }

  private async judge(words: string): Promise<number | null> {
    try {
      return await this.options.ask(words, this.before);
    } catch (error) {
      this.options.onProblem?.(error);
      return null;
    }
  }
}
