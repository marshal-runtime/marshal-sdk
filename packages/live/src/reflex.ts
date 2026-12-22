/**
 * Acting while the person is still talking. A Live model hears a sentence as it is said but calls its tool seconds after it ends (measured 2026-12-22:
 * gemini-live-duplex-1 4.3-5.6 s, gemini-4-live 2.7-3.0 s after the last word). Its transcript, though, arrives a few hundred milliseconds behind the voice. So
 * every new piece of what the person says goes, with the screen as it is, to one fast decision, and a step that is already clear is done at once. The
 * voice model keeps the talk; when its own tool call comes, the hands see the step in their history and answer that it is done.
 *
 * A step that submits, sends, buys, deletes or publishes is never done on half a sentence: it waits for the end of the words and the host's gate. So does
 * writing what they say, until they have gone on to something else after it: that part is then said in full, and is written while they talk.
 *
 * While the hands carry out a goal, the words are judged against it instead: they stop it, steer it, or have nothing to do with it.
 *
 * Being shown something is a lane of its own: an outline changes nothing, so it needs no gate and may be drawn wherever they work. The words alone say whether
 * they ask for it; only then is the screen read.
 */
import { SAYS, type StepAnswer } from "./decide.js";
import { THEIR_WORDS, type Look } from "./driver.js";
import { CHANGES_FROM, type Hands } from "./hands.js";

export interface ReflexOptions {
  readonly hands: Hands;
  /** Surer than a goal's step has to be: nobody asked for this press in a tool call. */
  readonly minConfidence?: number;
  /** How long after the last word the words count as finished. */
  readonly finishedAfterMs?: number;
  /** Whether their words may be about this interface right now: false while they work somewhere else, where the voice model's own calls reach. */
  readonly when?: () => boolean;
  /** false: nothing is outlined before the voice model asks for it. */
  readonly show?: false;
  readonly onDecision?: (answer: StepAnswer, words: string, finished: boolean) => void;
  /** A decision that failed; the voice model's own tool call still does the step. */
  readonly onProblem?: (error: unknown) => void;
}

const MIN_CONFIDENCE = 0.6;
/** For a harmless step once they have stopped talking, or have said all of it, and surely asked for something: with two fields to fill, either may come first, and each gets half the share. */
const MIN_CONFIDENCE_ASKED = 0.5;
const SURELY_ASKS = 0.9;
/** For a step that changes something: whether they ordered a change says nothing about which button is the right one. */
const MIN_CONFIDENCE_CHANGES = 0.75;
const FINISHED_AFTER_MS = 650;
/** The ears say when a stretch of talk is over, but over a second late. The short wait will do once a decision has found the words said to their end, and a pause after "then"
 * is no end. This long one is for ears that went away in the middle. */
const EARS_SILENT_MS = 3_000;
/** From here on what they ask for is said to its end. */
const WHOLE_FROM = 0.5;
/** Words this soon after a pause go on with the same request: people stop to breathe, and a transcript stalls, in the middle of a sentence. */
const SAME_TALK_MS = 4_000;
const MAX_STEPS = 12;
/** While they talk, one word more does not show that a text is over: it may as well be its next word. */
const GONE_ON_WORDS = 2;
/** From here on their words take back what was just entered. */
const TAKES_BACK_FROM = 0.5;

/** Surer than a guess, but a wrong outline costs only a look: the voice model's own marks replace it. */
const SHOW_FROM = 0.6;
/** Looking in another window, or for a word further down, only takes a moment; and what carries their own word is hardly the wrong thing. */
const LOOK_FROM = 0.5;
const LABEL_MAX = 60;
const NOTHING: Look = { url: "", title: "", text: "", controls: [] };

const bare = (text: string): string => text.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, "").replace(/\s+/g, " ").trim();
const wordCount = (text: string): number => text.split(/\s+/).filter((part) => SAYS.test(part)).length;
/** A text cut after its first `count` words. */
function cut(text: string, count: number): [string, string] {
  const parts = text.trim().split(/\s+/);
  let at = 0;
  for (let left = count; left > 0 && at < parts.length; at += 1) if (SAYS.test(parts[at] ?? "")) left -= 1;
  return [parts.slice(0, at).join(" "), parts.slice(at).join(" ")];
}

export class Reflex {
  private words = "";
  private done: string[] = [];
  private version = 0;
  private utterance = 0;
  /** These words went to a goal under way; they ask for nothing more of their own. */
  private spent = false;
  private finished = false;
  private heardAt = -Infinity;
  private busy = false;
  private deciding: AbortController | undefined;
  private endTimer: ReturnType<typeof setTimeout> | undefined;
  private off = false;
  /** A step that only waited for the end of the words: done without deciding again when no word was added and the screen is the same. */
  private held: { words: string; screen: string; answer: StepAnswer } | undefined;

  /** The stretch of talk being heard, all of it so far, and how many of its first words belong to something dealt with before. */
  private from: string | undefined;
  private stretch = "";
  private skip = 0;
  /** The words that came before that stretch. */
  private before = "";

  /** How many of the words were used up by what was written from them: only what comes after is still to be done. */
  private used = 0;
  /** What these words already ticked or wrote. The same words never do it again: a second press would undo the first, a second text would double it. */
  private readonly once = new Set<string>();
  /** The field that holds a text of theirs nobody pressed Enter for. */
  private waiting: string | undefined;
  /** The field the last text was meant for. */
  private field: string | undefined;

  private showing = false;
  /** What was outlined for these words. */
  private shown: string | undefined;
  /** The voice model draws for these words itself. */
  private drawn = false;

  constructor(private readonly options: ReflexOptions) {}

  /** What is outlined already for what they asked last, for the voice model to say so and not look for it again. */
  get outlined(): string | undefined {
    return this.shown;
  }

  /** The voice model drew its own marks: nothing is drawn over them for the same words. */
  marked(): void {
    this.drawn = true;
  }

  /** Another piece of what the person is saying. */
  hear(piece: string, complete = false): void {
    if (this.off || !piece) return;
    const now = Date.now();
    if (this.finished && (this.spent || now - this.heardAt > SAME_TALK_MS)) this.begin();
    else if (this.finished) this.words += " ";
    this.before = (this.words + piece).replace(/\s+/g, " ");
    this.skip = wordCount(this.stretch);
    this.arrived(this.before, complete);
  }

  /** Everything heard so far of one stretch of talk. It comes again and again, longer and better understood; only new words count as news. over: they stopped talking. */
  hearing(id: string, text: string, over = false): void {
    if (this.off || (!over && id === this.from && bare(text) === bare(this.stretch))) return;
    if (id !== this.from) {
      this.from = id;
      this.stretch = "";
      this.skip = 0;
      this.before = this.words;
    }
    if (this.finished && (this.spent || Date.now() - this.heardAt > SAME_TALK_MS)) this.begin();
    this.stretch = text;
    const words = `${this.before} ${cut(text, this.skip)[1]}`.replace(/\s+/g, " ").trim();
    if (words && bare(words) !== bare(this.words)) this.arrived(words, over, EARS_SILENT_MS);
    else if (over && !this.finished && this.words) this.arrived(this.words, true);
  }

  private arrived(words: string, complete: boolean, finishedAfterMs?: number): void {
    this.heardAt = Date.now();
    this.words = words;
    this.options.hands.said = words;
    this.version += 1;
    // A decision under way is left to finish: a step that was clear from fewer words is still what they asked for, and dropping it on every new word
    // would mean nothing is done until they stop talking.
    clearTimeout(this.endTimer);
    this.finished = complete;
    if (!complete) this.endsAfter(finishedAfterMs);
    void this.pump();
    void this.show();
  }

  /** The words count as finished this long after the last of them. */
  private endsAfter(ms = this.options.finishedAfterMs ?? FINISHED_AFTER_MS): void {
    clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      this.finished = true;
      this.version += 1;
      void this.pump();
      void this.show();
    }, Math.max(0, this.heardAt + ms - Date.now()));
  }

  /** The voice model answered or took the work over: what was said is dealt with. */
  begin(): void {
    clearTimeout(this.endTimer);
    this.words = "";
    this.before = "";
    this.skip = wordCount(this.stretch);
    this.utterance += 1;
    this.spent = false;
    this.held = undefined;
    this.used = 0;
    this.once.clear();
    this.waiting = undefined;
    this.field = undefined;
    this.done = [];
    this.shown = undefined;
    this.drawn = false;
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
      while (!this.off && seen !== this.version && SAYS.test(cut(this.words, this.used)[1]) && this.done.length < MAX_STEPS) {
        seen = this.version;
        const { utterance } = this;
        const [earlier, words] = cut(this.words, this.used);
        const upTo = wordCount(this.words);
        const finished = this.finished;
        if (hands.goal !== undefined) {
          await this.during(hands.goal, words, finished);
          continue;
        }
        if (this.spent || this.options.when?.() === false) return;
        const acted = await hands.exclusive(async () => {
          if (await hands.yieldToPerson()) return false;
          const look = await hands.options.driver.look();
          const deciding = new AbortController();
          this.deciding = deciding;
          if (seen !== this.version) return false;
          const screen = JSON.stringify([look.url, look.controls]);
          const held = finished && this.held?.words === words && this.held.screen === screen ? this.held.answer : undefined;
          this.held = undefined;
          const lately = hands.momentsAgo();
          let answer: StepAnswer;
          try {
            answer = held ?? await hands.options.decide({ from: "heard", ...hands.pointing(), words, finished, done: this.done, values: [], look, ...(earlier ? { earlier } : {}), ...(this.field ? { field: this.field } : {}), ...(lately.length ? { lately } : {}) }, deciding.signal);
          } catch (error) {
            if (!deciding.signal.aborted) this.options.onProblem?.(error);
            return false;
          }
          this.options.onDecision?.(answer, words, finished);
          if (!finished && seen === this.version && (answer.whole ?? 0) >= WHOLE_FROM) this.endsAfter();
          const sure = this.options.minConfidence ?? ((finished || answer.after === "something_else") && answer.changes < CHANGES_FROM && (answer.asks ?? 0) >= SURELY_ASKS ? MIN_CONFIDENCE_ASKED : MIN_CONFIDENCE);
          if (answer.next !== "act" || !answer.step || answer.confidence < sure) return false;
          const dictated = answer.step.kind === "type" && answer.step.value === THEIR_WORDS;
          if (dictated && answer.step.kind === "type") this.field = answer.step.ref;
          // A transcript loses words. The voice model heard them all, and writes this one with its own call.
          if (dictated && finished && answer.after === "unfinished") return false;
          // What they settled on instead is not known yet, or the writer missed it. The voice model heard the correction.
          if (dictated && finished && answer.after === "taking_it_back") return false;
          // Entering the new text would leave the old one next to it. The voice model's call puts it in the old one's place.
          if (dictated && answer.enter && (answer.takesBack ?? 0) >= TAKES_BACK_FROM) return false;
          const goneOn = answer.after === "something_else" && wordCount(answer.rest ?? "") >= GONE_ON_WORDS;
          if (!finished && ((dictated && !goneOn) || answer.changes >= CHANGES_FROM)) {
            this.held = { words, screen, answer };
            return false;
          }
          if (answer.changes >= CHANGES_FROM && answer.confidence < MIN_CONFIDENCE_CHANGES) return false;
          const { step } = answer;
          const on = "ref" in step ? look.controls.find(({ ref }) => ref === step.ref) : undefined;
          const mark = on && (dictated || (step.kind === "click" && on.on !== undefined)) ? JSON.stringify([step.kind, on.role, on.label, dictated ? answer.text?.toLowerCase() : ""]) : undefined;
          if (mark && this.once.has(mark)) return false;
          const enter = async (ref: string): Promise<void> => {
            const entered = await hands.perform({ next: "act", step: { kind: "submit", ref }, confidence: answer.confidence, changes: 0, ms: 0 }, look, words, "heard", undefined, deciding.signal);
            if (entered === "acted") this.done.push(hands.history[hands.history.length - 1]?.did ?? "");
          };
          // A box that takes one text after the other: the one still in it would be lost under the next.
          if (dictated && answer.enter && on && this.waiting === on.label) await enter(on.ref);
          const outcome = await hands.perform(answer, look, words, "heard", answer.text, deciding.signal);
          if (outcome !== "acted") return false;
          if (dictated) this.waiting = answer.enter ? undefined : on?.label;
          else if (step.kind === "submit") this.waiting = undefined;
          if (mark && utterance === this.utterance) this.once.add(mark);
          // With nothing said after it, the same words may still want it entered: they are looked at once more.
          if (dictated && utterance === this.utterance && (answer.rest || answer.enter)) this.used = upTo - wordCount(answer.rest ?? "");
          this.done.push(hands.history[hands.history.length - 1]?.did ?? "");
          if (dictated && answer.enter && step.kind === "type") await enter(step.ref);
          return true;
        });
        // One step done: the same words may ask for another.
        if (acted) seen = -1;
      }
    } catch (error) {
      // A screen that can not be read or pressed any more (its page was closed, say). Nobody awaits this work, so it is reported here; the next words try again.
      if (!this.off) this.options.onProblem?.(error);
    } finally {
      this.busy = false;
    }
  }

  /** Outlines what they ask to be shown. */
  private async show(): Promise<void> {
    const { hands } = this.options;
    const { driver, decide } = hands.options;
    if (this.showing || this.options.show === false || !driver.annotate) return;
    this.showing = true;
    try {
      let seen = -1;
      while (!this.off && seen !== this.version && !this.shown && !this.drawn && SAYS.test(this.words)) {
        seen = this.version;
        const { utterance, words, finished } = this;
        const over = (): boolean => this.off || this.drawn || utterance !== this.utterance;
        const asked = await decide({ from: "shown", words, finished, done: [], values: [], look: NOTHING });
        if (over() || asked.next !== "act" || (!finished && (asked.whole ?? 0) < WHOLE_FROM)) continue;
        // The window they work in, then another they named, then what lies beyond one look: each at most once.
        let where: { window?: string; find?: string } = {};
        let look: Look;
        let answer: StepAnswer;
        for (;;) {
          look = await driver.look(undefined, { things: true, ...where });
          const { windows, ...rest } = look;
          answer = await decide({ from: "which", ...hands.pointing(), words, finished, done: [], values: [], look: where.window || !windows ? rest : look, ...(where.find ? { narrowed: true } : {}) });
          this.options.onDecision?.(answer, words, finished);
          const { show } = answer;
          if (over() || !show || answer.confidence < LOOK_FROM) break;
          if ("window" in show && !where.window && !where.find) where = { window: show.window };
          else if ("find" in show && !where.find) where = { ...where, find: show.find };
          else break;
        }
        if (over() || !answer.show || !("ref" in answer.show) || answer.confidence < (where.find ? LOOK_FROM : SHOW_FROM)) continue;
        const { ref } = answer.show;
        const label = [...look.controls, ...(look.things ?? [])].find((thing) => thing.ref === ref)?.label.slice(0, LABEL_MAX) ?? "";
        if ((await driver.annotate([{ kind: "outline", ref, label }])) !== 0 && !over()) this.shown = label;
      }
    } catch (error) {
      // The voice model's own call still shows it; the next words try again.
      if (!this.off) this.options.onProblem?.(error);
    } finally {
      this.showing = false;
    }
  }

  /** The person talks while the hands work: a stop or a correction reaches the work before its next press. */
  private async during(goal: string, words: string, finished: boolean): Promise<void> {
    const { hands } = this.options;
    const { utterance } = this;
    let answer: StepAnswer;
    try {
      answer = await hands.options.decide({ from: "during", goal, words, finished, done: hands.history.slice(-6).map((step) => step.did), values: [], look: { url: "", title: "", text: "", controls: [] } });
    } catch (error) {
      this.options.onProblem?.(error);
      return;
    }
    this.options.onDecision?.(answer, words, finished);
    if (this.off || hands.goal !== goal || answer.confidence < (this.options.minConfidence ?? MIN_CONFIDENCE)) return;
    if (answer.next === "stop") hands.stop();
    else if (answer.next === "steer") hands.steer(words, utterance);
    else return;
    if (utterance === this.utterance) this.spent = true;
  }
}
