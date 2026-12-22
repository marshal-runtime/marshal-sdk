/**
 * The hands: look, decide one step, pass the gate, act, look again. Used for a goal the voice model hands over (`run`) and, through reflex.ts, for the
 * person's own words as they say them. One pair of hands per interface: two pieces of work never press at the same time, the person's own mouse and
 * keyboard always come first, and a stop or a change of mind takes effect before the next press.
 */
import { notYet, type DecideStep, type StepAnswer, type StepValue } from "./decide.js";
import { stepWords, THEIR_WORDS, type Driver, type Look, type Spot, type Step } from "./driver.js";

export interface HandsValue {
  readonly name: string;
  readonly about: string;
  readonly text: string;
}

export interface HandsStep {
  readonly did: string;
  readonly by: "goal" | "heard";
  readonly at: number;
  /** The text it wrote. */
  readonly wrote?: string;
}

export interface HandsResult {
  /** changed: they changed their mind about a goal that has words to write, and those words are not theirs any more. */
  readonly state: "changed" | "done" | "theirs" | "needs_ok" | "unsure" | "stopped" | "failed" | "budget";
  readonly steps: readonly string[];
  readonly note?: string;
  readonly screen: { readonly title: string; readonly url: string; readonly text: string };
}

export interface HandsOptions {
  readonly driver: Driver;
  readonly decide: DecideStep;
  /**
   * Asked before a step that may submit, send, buy, delete or publish. Defaults to refusing, so a host that forgets it gets hands that ask.
   * `words` is what the step is for; `asked` the chance that the person's own words asked for this very change (0 for a goal of the voice model's).
   */
  readonly allowChange?: (step: Step, look: Look, words: string, asked: number) => boolean | Promise<boolean>;
  readonly onStep?: (step: HandsStep) => void;
  readonly now?: () => number;
}

const MAX_STEPS = 14;
const MAX_MS = 60_000;
const MIN_CONFIDENCE = 0.3;
/** The same words in the same field once more is a retry; after that it is a loop, also on a screen that changes every time (a list that grows by one). */
const SAME_WORDS_MAX = 2;
export const changedNote = (words: string): string => `They changed their mind while this was being done: "${words}". Look at what is there now and ask again for what they want.`;
/** From here on a goal counts as met before anything is done for it. */
const SETTLED_FROM = 0.5;
/** The same once something was taken out of the goal: it still names that thing, which leaves the decision less sure that nothing is left. */
const SETTLED_WITHOUT_FROM = 0.3;
/** How many of the last steps the next piece of work is told of. */
const LATELY = 6;
/** How long after a step the person's words may still be about it. */
const MOMENTS_MS = 20_000;
/** At or above this chance that a step changes something, the gate is asked. */
export const CHANGES_FROM = 0.3;
/** For allowChange: a change goes ahead when the person's own finished words clearly asked for it, and otherwise waits for their yes. */
export const whenTheyAsked = (_step: Step, _look: Look, _words: string, asked: number): boolean => asked >= 0.9;
/** How long the hands stay off after the person's own last input. */
const PERSON_QUIET_MS = 1_200;
/** How long "this" may still mean what they pointed at. */
const POINTING_MS = 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class Hands {
  private readonly now: () => number;
  private readonly stopListening: (() => void) | undefined;
  private running: AbortController | undefined;
  private lock: Promise<unknown> = Promise.resolve();
  private personAt = -Infinity;
  /** What the person said since the goal started, by utterance: more words of one sentence replace its earlier ones. */
  private readonly steering = new Map<number, string>();
  private steers = 0;
  /** A held engine's current try, ended by a change of mind. */
  private attempt: AbortController | undefined;
  /** The goal being carried out now, for words said meanwhile to be judged against. */
  goal: string | undefined;
  /** The person's own latest words, for a goal to be read against. */
  said: string | undefined;
  /** What the person last pointed at. */
  private pointed: { readonly words: string; readonly at: number } | undefined;
  /** Everything done on this call, for a decision to know what is already taken care of. */
  readonly history: HandsStep[] = [];

  constructor(readonly options: HandsOptions) {
    this.now = options.now ?? Date.now;
    this.stopListening = options.driver.onPersonInput?.(() => {
      this.personAt = this.now();
    });
  }

  /** One at a time: whoever holds this may look and press. */
  exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.lock.then(work, work);
    // oxlint-disable-next-line zygstinct/no-swallowed-catch -- the failure goes to whoever awaits next (returned below); the lock only needs to open for the next piece of work
    this.lock = next.catch(() => undefined);
    return next;
  }

  /** The person used the mouse or keyboard themselves just now. */
  private personIsAtIt(): boolean {
    return this.now() - this.personAt < PERSON_QUIET_MS;
  }

  /** Waits until the person has let go of the mouse and keyboard. True when they had been using them. */
  async yieldToPerson(signal?: AbortSignal): Promise<boolean> {
    let yielded = false;
    while (!signal?.aborted && this.personIsAtIt()) {
      yielded = true;
      await sleep(100);
    }
    return yielded;
  }

  /** Gates and performs one decided step. */
  async perform(answer: StepAnswer, look: Look, words: string, by: HandsStep["by"], text?: string, signal?: AbortSignal): Promise<"acted" | "needs_ok" | "stopped" | "yielded" | { error: string }> {
    const { step } = answer;
    if (!step) return { error: "There was no step to do." };
    // They took over while it was being decided: the screen it was decided on is not theirs any more. Not asked again after the gate, where their input may be the yes.
    if (this.personIsAtIt()) return "yielded";
    if (answer.changes >= CHANGES_FROM && !(await (this.options.allowChange?.(step, look, words, by === "heard" ? (answer.asked ?? 0) : 0) ?? false))) return "needs_ok";
    if (signal?.aborted) return "stopped";
    const outcome = await this.options.driver.act(step, text, signal);
    if (!outcome.ok) return { error: outcome.error ?? "The press did not go through." };
    const done: HandsStep = { did: stepWords(step, look, text), by, at: this.now(), ...(text ? { wrote: text } : {}) };
    this.history.push(done);
    this.options.onStep?.(done);
    return "acted";
  }

  /**
   * What was done lately, for the next piece of work to know. A transcript can lose the end of what was said: a text that is only the beginning of one of these
   * values was written before all of it came, and is not done. A decision knows a value by its name only, so it is told
   * which of them were written and which were not.
   */
  doneLately(values: readonly { readonly name: string; readonly text: string }[] = [], last = LATELY): string[] {
    const plain = (text: string) => text.toLowerCase().replace(/\s+/g, "");
    const lately = this.history.slice(-last);
    const unwritten = values.filter(({ text }) => !lately.some(({ wrote }) => wrote && plain(wrote) === plain(text)));
    const steps = lately.map(({ did, wrote }) => {
      const same = wrote && values.find(({ text }) => plain(text) === plain(wrote));
      if (same) return `${did}, which is the value ${same.name}`;
      const whole = wrote && values.find(({ text }) => text.toLowerCase().startsWith(`${wrote.toLowerCase()} `));
      return whole ? `${did}, but that is only the beginning of ${whole.name}, which still has to be written there in full` : did;
    });
    return steps.length && unwritten.length ? [...steps, ...unwritten.map(({ name }) => notYet(name))] : steps;
  }

  /** The values as a decision may know them. The text goes along only for one that is not written yet and that the person said aloud: they may have taken it back. */
  valuesFor(values: readonly HandsValue[]): StepValue[] {
    const said = (this.said ?? "").toLowerCase();
    const lately = this.history.slice(-LATELY);
    return values.map(({ name, about, text }) => ({ name, about, ...(text && said.includes(text.toLowerCase()) && !lately.some(({ wrote }) => wrote?.toLowerCase() === text.toLowerCase()) ? { aloud: text } : {}) }));
  }

  /** The person points at something: "this" in their words means it. */
  pointAt(spot: Pick<Spot, "ref" | "role" | "label">): void {
    this.pointed = { words: `${spot.ref ? `${spot.ref} ` : ""}${spot.role} "${spot.label}"`, at: this.now() };
  }

  /** For a decision: what they are pointing at. */
  pointing(): { readonly pointing?: string } {
    return this.pointed && this.now() - this.pointed.at < POINTING_MS ? { pointing: this.pointed.words } : {};
  }

  /** What was done moments ago, for words that may take it back. */
  momentsAgo(): string[] {
    return this.history.slice(-LATELY).filter(({ at }) => this.now() - at < MOMENTS_MS).map(({ did }) => did);
  }

  /**
   * Whether what was done as they spoke already meets a goal the voice model hands over a moment later. For a host whose own engine carries goals out, asked
   * within `hold`: an engine that starts on a met goal does it a second time, and ticks off what was just ticked. The loop here asks this with its first step.
   */
  async settled(goal: string, values: readonly HandsValue[] = [], signal?: AbortSignal): Promise<{ readonly met: boolean; /** Names of the values they took back: the engine is not to get them. */ readonly tookBack: readonly string[] }> {
    if (!this.history.slice(-LATELY).some(({ by }) => by === "heard")) return { met: false, tookBack: [] };
    const look = await this.options.driver.look(signal);
    const answer = await this.options.decide({ from: "goal", words: goal, done: this.doneLately(values), values: this.valuesFor(values), look, ...(this.said ? { said: this.said } : {}) }, signal);
    const { tookBack = [] } = answer;
    return { met: answer.next === "done" && answer.confidence >= (tookBack.length ? SETTLED_WITHOUT_FROM : SETTLED_FROM), tookBack };
  }

  /** A change of mind while a goal runs ("no, the other one"): the next decision reads it, and one already being made is dropped. */
  steer(words: string, utterance = -1): boolean {
    if (!this.running) return false;
    this.steering.set(utterance, words);
    this.steers += 1;
    this.attempt?.abort();
    return true;
  }

  private wordsNow(goal: string): string {
    return this.steering.size ? `${goal}. They have since said: ${[...this.steering.values()].join(" ")}` : goal;
  }

  stop(): void {
    this.running?.abort();
  }

  dispose(): void {
    this.stop();
    this.stopListening?.();
  }

  /** `window`: the one to work in, for a driver that reaches more than one. */
  run(goal: string, values: readonly HandsValue[] = [], signal?: AbortSignal, window?: string): Promise<HandsResult> {
    return this.own(goal, (own) => this.loop(goal, values, own, window), signal);
  }

  /**
   * Keeps the hands for one goal while a host's own engine carries it out, so the two never press at once. The person's words are judged against the goal
   * meanwhile: a stop ends `work` through its signal, and a change of mind ends it and starts it again with what they said added to `words`.
   */
  hold<T>(goal: string, work: (words: string, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.own(
      goal,
      async (own) => {
        for (;;) {
          const attempt = new AbortController();
          const stop = () => attempt.abort();
          own.addEventListener("abort", stop, { once: true });
          if (own.aborted) stop();
          this.attempt = attempt;
          const steered = this.steers;
          try {
            const result = await work(this.wordsNow(goal), attempt.signal);
            if (own.aborted || steered === this.steers) return result;
          } finally {
            this.attempt = undefined;
            own.removeEventListener("abort", stop);
          }
        }
      },
      signal,
    );
  }

  private own<T>(goal: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    return this.exclusive(async () => {
      const own = new AbortController();
      const stop = () => own.abort();
      signal?.addEventListener("abort", stop, { once: true });
      if (signal?.aborted) own.abort();
      this.running = own;
      this.steering.clear();
      this.goal = goal;
      try {
        return await work(own.signal);
      } finally {
        signal?.removeEventListener("abort", stop);
        this.running = undefined;
        this.goal = undefined;
      }
    });
  }

  private async loop(goal: string, values: readonly HandsValue[], signal: AbortSignal, window?: string): Promise<HandsResult> {
    const { driver, decide } = this.options;
    const lookNow = () => driver.look(signal, window ? { window } : undefined);
    const startedAt = this.now();
    const steps: string[] = [];
    // The reflex may have done part of this already: the goal's first decision has to know.
    const before = Math.min(this.history.length, LATELY);
    let look = await lookNow();
    const end = (state: HandsResult["state"], note?: string): HandsResult => ({ state, steps, ...(note ? { note } : {}), screen: { title: look.title, url: look.url, text: look.text.slice(0, 1_200) } });
    let unsure = 0;
    const { steers } = this;
    const wrote = new Map<string, number>();
    /** The last press when it left the screen as it was: pressing there again does nothing more. */
    let idle: string | undefined;
    for (let count = 0; count < MAX_STEPS; count += 1) {
      if (signal.aborted) return end("stopped");
      if (this.now() - startedAt > MAX_MS) return end("budget");
      if (await this.yieldToPerson(signal)) look = await lookNow();
      if (values.length && steers !== this.steers) return end("changed", changedNote([...this.steering.values()].join(" ")));
      const steered = this.steers;
      const words = this.wordsNow(goal);
      let answer: StepAnswer;
      try {
        answer = await decide({ from: "goal", ...this.pointing(), words, done: this.doneLately(values, before + steps.length), values: this.valuesFor(values), look, ...(this.said ? { said: this.said } : {}) }, signal);
      } catch (error) {
        return signal.aborted ? end("stopped") : end("failed", error instanceof Error ? error.message : "The decision failed.");
      }
      // Decided before the change of mind, or before the person took over: decide again on what is there now.
      if (steered !== this.steers || this.personIsAtIt()) continue;
      if (answer.next === "done") return end("done");
      if (answer.next === "theirs") return end("theirs");
      if (answer.next === "wait" || answer.confidence < MIN_CONFIDENCE) {
        unsure += 1;
        if (unsure > 3) return end("unsure", answer.step ? `Not sure enough to ${stepWords(answer.step, look)}.` : undefined);
        await sleep(250);
        look = await lookNow();
        continue;
      }
      unsure = 0;
      const { step } = answer;
      const written = step?.kind === "type" || (step?.kind === "gesture" && step.gesture === "set_value") ? step.value : undefined;
      const text = written === THEIR_WORDS ? answer.text : values.find((value) => value.name === written)?.text;
      if (step?.kind === "type") {
        const same = JSON.stringify([look.controls.find(({ ref }) => ref === step.ref)?.label, text]);
        wrote.set(same, (wrote.get(same) ?? 0) + 1);
        if ((wrote.get(same) ?? 0) > SAME_WORDS_MAX) return end("unsure", `The same words went into the same field ${SAME_WORDS_MAX} times and the goal is still not met.`);
      }
      if (step?.kind === "click" && step.ref === idle) return end("unsure", `Doing this changed nothing on the screen: ${stepWords(step, look)}. It may be done already, so look before saying either way.`);
      const outcome = await this.perform(answer, look, words, "goal", text, signal);
      if (outcome === "stopped") return end("stopped");
      if (outcome === "yielded") continue;
      if (outcome === "needs_ok") return end("needs_ok", answer.step ? `Not done yet, it needs their yes: ${stepWords(answer.step, look)}` : undefined);
      if (typeof outcome === "object") return end("failed", outcome.error);
      steps.push(this.history[this.history.length - 1]?.did ?? "");
      const was = look;
      look = await lookNow();
      idle = step?.kind === "click" && look.text === was.text && look.url === was.url && JSON.stringify(look.controls) === JSON.stringify(was.controls) ? step.ref : undefined;
    }
    return end("budget");
  }
}
