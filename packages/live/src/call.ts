/**
 * A whole call, the same on every surface: the microphone going up, the voice coming down, the tools, what the call sees, the hands that act while the person is
 * still talking, and the line reopened with what was said when it drops. A surface gives it a way to get a ticket, its sound, its tools and its driver.
 */
import { HeldVoice } from "./hold-voice.js";
import type { Hands, HandsOptions, HandsStep } from "./hands.js";
import { createHandsTools } from "./hands-tools.js";
import { FRAME_GAP_MS, LineRefused, openLine, type DrawNote, type Line, type LiveSocket, type Unheard } from "./line.js";
import { answersWaitMs, LINE_QUIET_MS, MOVE_QUIET_MS, NEWS_HEARD_MS, newsMayGo, PERSON_WAITS_MS, SENTENCE_OVER_MS, type QuietLine } from "./moments.js";
import { AUDIBLE_RMS, rmsOf } from "./pcm.js";
import { MicTail } from "./mic-tail.js";
import { PersonVoice } from "./person-voice.js";
import { Reflex, type ReflexOptions } from "./reflex.js";
import { fitPicture, SIGHT_STREAM, SightLoop, type FrameSource, type Sight } from "./sight.js";
import { TurnOver, type AskTurnOver } from "./turn-over.js";
import type { Spot } from "./driver.js";
import type { LiveEvent, LiveTicket, Side, ToolCall, ToolResult } from "./wire.js";
import { wordStarts } from "./words.js";

export type CallPhase = "idle" | "connecting" | "live" | "reconnecting" | "ended" | "failed";

export interface CallLine {
  readonly id: string;
  readonly who: Side;
  readonly text: string;
  /** The person cut the agent off here. What it says next is a new line, often the same sentence whole. */
  readonly cut?: true;
}

export interface CallAction {
  readonly id: string;
  readonly text: string;
  readonly status: "running" | "done" | "failed";
}

export interface CallState {
  readonly phase: CallPhase;
  readonly reason?: string;
  readonly muted: boolean;
  readonly speaking: boolean;
  readonly lines: readonly CallLine[];
  readonly actions: readonly CallAction[];
  readonly startedAt?: number;
  /** Who supplies the picture of the person's screen that the model sees now; without one, `sightProblem` says why. */
  readonly sight?: FrameSource["kind"];
  readonly sightProblem?: string;
  readonly eyes?: string;
  readonly eyesProblem?: string;
}

export interface CallAudio {
  /**
   * Opens the microphone (its permission prompt may take a while) and hands on 40 ms blocks of 16 kHz mono PCM. A host that silences the echo in them hands on what the
   * microphone took as well (`taken`): with stretches of it blanked, a loud fan stands out of the room and passes for the person (notOverThem).
   */
  start(onBlock: (pcm: Int16Array, taken?: Int16Array) => void): Promise<void>;
  /** `realtime`: the voice of a Duplex line, in step with the microphone. It is never cut, held or lowered here; what piles up loses its silence (pcm.ts catchUp). */
  play(pcm: ArrayBuffer, sampleRate: number, realtime?: boolean): void;
  /** The person cut in: drop everything not yet heard. */
  flush(): void;
  /** Where the microphone travels as a media track (WebRTC), muting has to silence it here: the call can only stop sending blocks. */
  setMuted?(muted: boolean): void;
  /** Whether the voice is still coming out of the speakers. Without it the call takes the voice to be over when it stops arriving. */
  playing?(): boolean;
  /** How far behind the line the voice is heard, where this side plays it. */
  behindMs?(): number;
  stop(): void;
}

export interface ToolContext<Call = LiveCall> {
  /** Every tool the model asked for in the same breath, this one included. */
  readonly batch: readonly string[];
  /** Fires when the model takes the call back, the person says stop, or the call ends. */
  readonly signal: AbortSignal;
  readonly call: Call;
  /** Rewrites the line the screen shows for this call of the tool ("Sent to Airflow monitor"). */
  label(text: string): void;
  /** Sends a picture of the screen (base64 JPEG) with this answer. */
  show(jpeg: string): void;
}

/** Something the call can look at. `start` throws a reason the person can read. */
export interface Eye {
  start?(): Promise<void>;
  /** A base64 JPEG of what is there now. */
  frame(): Promise<string | null | undefined>;
  stop?(): void;
}

export interface CallTool<Call = LiveCall> {
  /** What the screen shows while it runs. */
  readonly doing?: (args: Record<string, unknown>) => string;
  /** Beside whatever else runs. Otherwise tools run in the order they were asked for. */
  readonly parallel?: boolean;
  run(args: Record<string, unknown>, context: ToolContext<Call>): Promise<Record<string, unknown>>;
}

export interface LiveCallOptions {
  /**
   * A fresh ticket for each line. `carry` holds the last lines of the talk when the line is a replacement. `atPause`: the line before it still works and nobody waits
   * for a word of the agent's, so the new line has nothing to go on with until the person speaks.
   */
  readonly ticket: (carry?: readonly CallLine[], how?: { readonly atPause: boolean }) => Promise<LiveTicket>;
  readonly audio: () => CallAudio;
  readonly socket?: (url: string, audio: CallAudio) => LiveSocket;
  readonly tools?: Readonly<Record<string, CallTool>>;
  /** Runs every tool not in `tools` (a host whose tools live on a server). */
  readonly otherTool?: (name: string, args: Record<string, unknown>, context: ToolContext) => Promise<Record<string, unknown>>;
  /** Hands on an interface. The call then also answers the tools in HANDS_TOOLS. */
  readonly hands?: HandsOptions & { /** false: only the model's own tool calls move the hands. minConfidence: higher where most talk is not about the screen. */ readonly reflex?: false | Pick<ReflexOptions, "minConfidence" | "onDecision" | "when" | "show">; /** The eyes whose pictures show exactly what these hands work on. With one, a part of the picture can be pointed at. */ readonly eye?: string | readonly string[] };
  /** Who supplies a picture a second of what the person is looking at (sight.ts). */
  readonly sight?: Sight;
  /** What the call can look at beside that, by name. The name is also the picture stream's. */
  readonly eyes?: Readonly<Record<string, Eye>>;
  readonly drawNote?: DrawNote;
  /** false: note cards are only shown, without the spoken cue that takes the microphone's place for 1.4 s (line.ts). */
  readonly cue?: false;
  readonly onEnd?: (state: CallState) => void;
  readonly onProblem?: (error: unknown) => void;
  /** Everything that comes over the line, before the call acts on it: for a trace or a host with its own screen. */
  readonly onEvent?: (event: LiveEvent, from: "voice" | "ears") => void;
  /** The host's words around news from tellWhenQuiet; several that came meanwhile go as one. */
  readonly newsWords?: (news: readonly string[]) => string;
  /**
   * While the person speaks, and until they have been quiet for a while, the agent's voice is held (hold-voice.ts): after a short word it goes on from the same place,
   * after more only what answers all of it is played. onEvent then has the voice as it is heard, and the agent is told what they did not hear. Only on an
   * Interactions line, which sends no event when it is interrupted; not for a voice that arrives as a media track.
   *
   * Leave it off: a Duplex model gives way by itself, and holding its voice makes it late (Google's Duplex guide; Omer, 2026-12-24). No surface sets it any more.
   */
  readonly notOverThem?: boolean;
  /**
   * On an Interactions line, as Google's guide has it: the voice goes to `audio` as it comes, silence included, and is never flushed; and a line that drops is opened
   * again to the same interaction, which still knows the talk and waits for the answers of the tools that run. host.ts always sets it. Without effect on a Bidi line;
   * notOverThem does not go with it.
   */
  readonly straight?: true;
  /**
   * With notOverThem: asked once they go quiet, whether they have finished. Sure that they have, the voice waits 0.9 s of quiet instead of 2 s; sure that they stopped
   * in the middle of a thought, 3.2 s (hold-voice.ts waitFor). Without it, or without an answer, it is always 2 s.
   */
  readonly askTurnOver?: AskTurnOver;
  /** How the agent is told that these words of its own were not played. */
  readonly unheardWords?: (said: string) => string;
  /** The person is asked something outside the talk (a yes to a press): news waits as it does for their words. */
  readonly personAsked?: () => boolean;
  /** Nobody spoke for a while, nothing is running, and the agent owes a turn: what to tell it, once until something moves. A model that calls a tool inside its own sentence often neither finishes it nor takes another turn. */
  readonly onQuietLine?: (quiet: QuietLine) => string | undefined;
  /**
   * On an Interactions line: how long the model waits for this tool before it is told that it runs. Kept waiting, that model fills the time with talk. The tool
   * goes on, the next one still waits for it, and what it brought is told when it is done (lateWords).
   */
  readonly slowAfterMs?: (tool: string) => number | undefined;
  readonly lateWords?: (tool: string, result: Record<string, unknown>) => string;
  /** How words the person typed are told to the model. */
  readonly typedWords?: (said: string) => string;
  /** false: a dropped line ends the call (a host whose ticket can't carry the talk on). */
  readonly reopen?: boolean;
  readonly connectTimeoutMs?: number;
  readonly frameEveryMs?: number;
  readonly retryDelay?: (failures: number) => Promise<void>;
}

const FIND = { type: "string", description: "A word or a number that is written on what you look for, as short as will tell it apart" } as const;

/** The tools a call with hands declares to the model. Add them to the ticket's tools on the server. */
export const HANDS_TOOLS = [
  {
    name: "do",
    description:
      "Carries out what the person asked on their screen, start to finish, and returns what the screen shows after. Your hands also act on their words as they speak, so a step may already be done when you call this: the answer says what was done. needs_ok means a step waits for their yes; ask them, then call do again with their_yes true.",
    parameters: {
      type: "object",
      properties: {
        goal: { type: "string", description: "What they asked for, in plain words" },
        values: { type: "array", description: "Words to write that are not in the goal, if any", items: { type: "object", properties: { name: { type: "string" }, about: { type: "string" }, text: { type: "string" } }, required: ["name", "about", "text"] } },
        their_yes: { type: "boolean", description: "They just said yes to the step that was waiting" },
      },
      required: ["goal"],
    },
  },
  { name: "stop_hands", description: "Stops the hands at once.", parameters: { type: "object", properties: {} } },
  { name: "read_screen", description: "What is on their screen now: its title and text, the controls, and the other things that can be pointed at (headings, rows, pictures), each with a ref. What is marked away is scrolled out of sight. A long list or page has more than fits here: with find, it is searched to its end.", parameters: { type: "object", properties: { find: FIND } } },
  {
    name: "point_at",
    description:
      "Shows them something on their screen while they go on working: outlines it, with a few words next to it. The outline stays on that thing when they scroll, and what is out of sight is scrolled to first. Name it by its ref from read_screen; for a part of a picture or a chart, or what has no ref, give box instead, on the latest picture you see. Without either the words are written on the screen. A new list replaces the old marks, and an empty one clears them.",
    parameters: {
      type: "object",
      properties: { marks: { type: "array", items: { type: "object", properties: { ref: { type: "string" }, box: { type: "array", items: { type: "number" }, description: "[top, left, bottom, right], each 0 to 1000 across the picture" }, label: { type: "string", description: "A few words" } }, required: ["label"] } } },
      required: ["marks"],
    },
  },
] as const;

const WINDOW = { type: "string", description: "Which window, by its id from read_screen's windows. Without it, the one they work in" } as const;
/** The same tools for hands that reach every window on the screen, not one page. */
export const SCREEN_TOOLS = HANDS_TOOLS.map((tool) => {
  if (tool.name === "do") return { ...tool, parameters: { ...tool.parameters, properties: { ...tool.parameters.properties, window: WINDOW } } };
  if (tool.name === "read_screen")
    return {
      ...tool,
      description: "What is in one window on their screen now: its title and text, the controls, and the other things that can be pointed at (headings, rows, pictures), each with a ref. What is marked away is scrolled out of sight. A long list or page has more than fits here: with find, it is searched to its end. windows names every window that is open there, in any app.",
      parameters: { type: "object", properties: { find: FIND, window: WINDOW } },
    };
  return tool;
});

const IDLE: CallState = { phase: "idle", muted: false, speaking: false, lines: [], actions: [] };
const CARRY_LINES = 30;
const ACTIONS_KEPT = 6;
const MOMENT_EVERY_MS = 400;
/** Words written down now were said this lately at the most. */
const WORDS_LATE_MAX_MS = 10_000;
const STARTED: Record<string, unknown> = { ok: true, state: "started", note: "running; its result will arrive as an APP NOTE card" };
const notHeard = (said: string): string => `They did not hear you say "${said}": they were talking, so it was not played. Say it again only if they still need it.`;
const inOneGo = (news: readonly string[]): string => (news.length === 1 ? (news[0] ?? "") : news.map((item, index) => `${index + 1}. ${item}`).join("\n"));
const cannotSee = (why: string): string => `You cannot see their screen now: ${why} Any picture of it from before is old. Don't say or guess what is on it: use your tools, or ask them.`;
const SEES_AGAIN = "You see their screen again: the newest picture is what they are looking at now.";
const POINTED_TEXT = 400;
const stillAtWork = (names: readonly string[]): string => `Still at work from before, do not start it again: ${names.join(", ")}. What it brings will be told when it is done.`;
const MAX_FAILED_REOPENS = 3;
/** Google keeps a conversation nobody is connected to for 60 s: it is tried for this long, each try for BACK_TIMEOUT_MS at the most. */
const BACK_WITHIN_MS = 50_000;
const BACK_TIMEOUT_MS = 8_000;
const BACK_EVERY_MS = 4_000;
/** Duplex sends sound without a break. Its longest pause in 11 recorded calls was 5.1 s; after this long without anything the line is dead. */
const DEAD_AFTER_MS = 10_000;
/** A try to open a new conversation is not spent on a page that has no network; it is waited for this long. */
const OFFLINE_WAIT_MS = 30_000;
/** The end of the voice after Google ended the conversation is waited for this long. */
const HEARD_OUT_MS = 10_000;
/** A line that is about to be dropped and does not say when is used for this long at most. */
const LINE_LEFT_MS = 60_000;
/** The call is on another line this long before the old one is dropped, also when nobody paused. */
const MOVE_SPARE_MS = 10_000;
const movesWithin = (leftMs: number): number => Math.max(leftMs - MOVE_SPARE_MS, leftMs / 2);
/** After a pause that was too short to change lines in, the next one is not tried for this long; and so many are tried. */
const MOVE_AGAIN_MS = 5_000;
const MOVE_TRIES = 6;
/** An open turn without a sound for this long is not going on. */
const TURN_LEFT_OPEN_MS = 5_000;
/** Ears that dropped sooner than this never really worked. */
const EARS_STEADY_MS = 10_000;
/** The most of the person's sound that is kept for ears that are not up yet. */
const EARS_KEPT_MS = 10_000;
/** The voice model writes words down up to this long after they were said. */
const MODEL_WRITES_LATE_MS = 3_000;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Only a page says these; elsewhere there is nothing to listen to. */
const page = globalThis as { addEventListener?: Window["addEventListener"]; removeEventListener?: Window["removeEventListener"]; navigator?: { onLine?: boolean } };
const offline = () => page.navigator?.onLine === false;
/** This long, or until the page says that its network is back. */
const sleepOrOnline = (ms: number) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      page.removeEventListener?.("online", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    page.addEventListener?.("online", done);
  });
const words = (value: unknown): string => (typeof value === "string" ? value : "");
const messageOf = (error: unknown, fallback: string): string => (error instanceof Error && error.message ? error.message : fallback);

export class LiveCall {
  private current: CallState = IDLE;
  private readonly listeners = new Set<() => void>();
  private readonly tools: Readonly<Record<string, CallTool>>;
  readonly hands: Hands | undefined;
  private readonly reflex: Reflex | undefined;
  private audio: CallAudio | undefined;
  private line: Line | undefined;
  private ticket: LiveTicket | undefined;
  /** Bumped by every start and end, so what an earlier call was still waiting for is dropped. */
  private run = 0;
  private lineRun = 0;
  /** The line dropped and is being opened again to the same interaction. */
  private goingBack = false;
  /** Google ended the conversation; the last of the voice is still being heard. */
  private over = false;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly running = new Map<string, { readonly name: string; readonly stop: AbortController }>();
  /** The calls that run one after another and are not done. */
  private readonly inTurn = new Set<string>();
  /** Calls the model took back: their work stops and nothing is answered. */
  private readonly takenBack = new Set<string>();
  private answers: ToolResult[] = [];
  /** The transcript the newest words came from: a new one is a new turn, which starts a new sentence. */
  private wordsFrom = "";
  /** The listen-only line. While it is open the person's words come from it, and the voice model's own version of them is not used. */
  private ears: Line | undefined;
  /**
   * What the person said while the ears are on their way, for them to hear first: once they are up the voice model's own version is not used, also of words said before.
   * Not set when no ears are coming.
   */
  private forEars: { readonly at: number; readonly ms: number; readonly pcm: Int16Array }[] | undefined;
  /** Where on the screen the words the ears are writing down belong. */
  private caption: { id: string; line: string; before: string } | undefined;
  /** What the ears wrote last of the stretch of talk under way, and the longest they wrote of it. */
  private stretch = { id: "", words: 0, longest: "" };
  private readonly held: HeldVoice | undefined;
  private readonly turnOver: TurnOver | undefined;
  private agentTurnOpen = false;
  /** On a line whose voice is held: the host was given some of a reply and has not been told that it is over; and the line has closed that reply. */
  private endOwed = false;
  /** The newest sign of the reply whose end is owed: its written words can come before its sound. */
  private replyAt = 0;
  private replyClosed = false;
  /** Tool calls the model has no answer to yet, not even that they run. */
  private readonly unanswered = new Set<string>();
  /** The line is about to be dropped: when the call moves to another at the latest, when it next may, how often it tried, and whether it is at it. */
  private leaving: { readonly by: number; from: number; tries: number; busy: boolean } | undefined;
  /** Tools the call kept working when it moved to another line. */
  private readonly outlived = new Set<{ readonly name: string; readonly stop: AbortController }>();
  /** When its last sound arrived, when each side was last heard, and when something last went to the agent that it owes a turn for. */
  private soundAt = 0;
  private agentAt = 0;
  private personAt = 0;
  /** When they last said something that waits on the agent, and when its voice was last really heard: a silent piece and a turn that only closes answer nothing. */
  private askedAt = 0;
  private agentHeardAt = 0;
  private personVoice = new PersonVoice();
  private readonly micTail = new MicTail();
  /** From when on no line may have heard the person; undefined while one does. */
  private unheardSince: number | undefined;
  private movedAt = 0;
  private personWaits = false;
  private quietTold = false;
  private news: string[] = [];
  private newsSince = 0;
  /** News it was given and has not finished telling: a line that drops now takes it along, so the next line is given it again. */
  private telling: { readonly news: readonly string[]; readonly words: string; readonly at: number; heardMs: number; lostMs: number } | undefined;
  /** News that was cut short and told again: it is once, or a person who talks a lot hears it over and over. */
  private toldAgain = new Set<string>();
  /** What the next line is told: what tools brought that a line gone since had asked for, and what was said to the agent while there was none. */
  private late: { readonly words: string; readonly picture?: string; readonly turn?: boolean; readonly now?: boolean }[] = [];
  private moments: ReturnType<typeof setInterval> | undefined;
  private answersSince = 0;
  private answersTimer: ReturnType<typeof setTimeout> | undefined;
  private actionSeq = 0;
  private eyesRun = 0;
  private lastPicture: string | undefined;
  private eye: Eye | undefined;
  private sight: SightLoop | undefined;
  /** Whether the model was last told that it sees nothing; undefined when a line dropped before that surely arrived. And the words it was told so in. */
  private toldBlind: boolean | undefined = false;
  private readonly sightWords = new Set<string>();

  constructor(private readonly options: LiveCallOptions) {
    const { hands } = options;
    if (this.frameSources().length && options.eyes?.[SIGHT_STREAM]) throw new Error(`On a call with sight no eye may be called "${SIGHT_STREAM}".`);
    let handsTools: Readonly<Record<string, CallTool>> = {};
    if (hands) {
      const made = createHandsTools({
        ...hands,
        onStep: (step) => {
          this.showStep(step);
          hands.onStep?.(step);
        },
        seeing: () => this.current.eyes ?? (this.current.sight && SIGHT_STREAM),
        reflex: () => this.reflex,
        stop: () => this.stopWork(),
      });
      this.hands = made.hands;
      handsTools = made.tools;
      hands.driver.onStop?.(() => this.stopWork());
      if (hands.reflex !== false) this.reflex = new Reflex({ hands: this.hands, ...hands.reflex, ...(options.onProblem ? { onProblem: options.onProblem } : {}) });
    }
    if (options.notOverThem && !options.straight)
      this.held = new HeldVoice({
        deliver: (event) => this.onEvent(event),
        onUnheard: (said, ms) => {
          this.newsUnheard(ms);
          if (said) this.tell(options.unheardWords?.(said) ?? notHeard(said), { turn: false });
        },
        flush: () => this.audio?.flush(),
        inputRate: () => this.ticket?.inputRate ?? 16_000,
        outputRate: () => this.ticket?.outputRate ?? 24_000,
      });
    const { held } = this;
    if (held && options.askTurnOver)
      this.turnOver = new TurnOver({
        held: () => held.held(),
        personDone: (done, since) => held.personDone(done, since),
        ask: options.askTurnOver,
        ...(options.onProblem ? { onProblem: options.onProblem } : {}),
      });
    this.tools = { ...handsTools, ...options.tools };
  }

  getState = (): CallState => this.current;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  get active(): boolean {
    return this.current.phase === "connecting" || this.current.phase === "live" || this.current.phase === "reconnecting";
  }

  async start(): Promise<void> {
    if (this.active) return;
    const run = ++this.run;
    this.queue = Promise.resolve();
    this.answers = [];
    this.agentTurnOpen = this.goingBack = this.over = false;
    this.leaving = undefined;
    this.soundAt = this.replyAt = this.agentAt = this.personAt = this.movedAt = this.askedAt = this.agentHeardAt = 0;
    this.personVoice = new PersonVoice();
    this.micTail.clear();
    this.unheardSince = undefined;
    this.personWaits = this.quietTold = false;
    this.news = [];
    this.telling = undefined;
    this.forEars = [];
    this.current = { ...IDLE, phase: "connecting" };
    this.emit();
    const audio = this.options.audio();
    this.audio = audio;
    try {
      // The microphone first: its prompt can take a while, and a ticket is short-lived.
      await audio.start((pcm, taken) => {
        if (this.current.muted) return;
        this.personVoice.mic(taken ?? pcm, this.ticket?.inputRate ?? 16_000, this.sounding() || Date.now() - this.agentHeardAt < SENTENCE_OVER_MS);
        if (this.ticket?.protocol === "interactions") this.held?.mic(taken ?? pcm);
        const { silent } = this.micTail.add(pcm);
        this.line?.audio(pcm, silent);
        this.toEars(pcm);
      });
      if (run !== this.run) return audio.stop();
      await this.open();
    } catch (error) {
      if (run !== this.run) return;
      this.options.onProblem?.(error);
      this.finish("failed", messageOf(error, "The call could not start."));
      return;
    }
    if (run !== this.run) return;
    this.movedAt = Date.now();
    this.moments = setInterval(() => this.atMoment(), MOMENT_EVERY_MS);
    this.set({ phase: "live", startedAt: Date.now() });
    this.openSight();
  }

  end(reason = "Call ended"): void {
    if (this.active) this.finish("ended", reason);
  }

  setMuted(muted: boolean): void {
    this.audio?.setMuted?.(muted);
    if (muted) this.line?.hush();
    this.set({ muted });
  }

  /** The person typed instead of talking: the hands act on it at once, and the model is told. */
  type(text: string): void {
    const said = text.trim();
    if (!said || (!this.line && this.current.phase !== "reconnecting")) return;
    this.set({ lines: [...this.current.lines, { id: `typed-${++this.actionSeq}`, who: "person", text: said }] });
    this.reflex?.begin();
    this.reflex?.hear(said, true);
    this.tellEnd(true);
    this.personSpoke();
    const told = this.options.typedWords?.(said) ?? `The person typed: ${said}`;
    if (this.line) this.line.tell(told, { now: true });
    else this.late.push({ words: told, now: true });
  }

  /**
   * The person pointed at something, on this screen or anywhere else: from now on "this" in their words is that. `asking` is what they typed with it.
   * `where` names the window or app; `picture` (base64 JPEG) shows it.
   */
  pointed(spot: Omit<Spot, "ref"> & { readonly ref?: string }, options: { readonly where?: string; readonly picture?: string; readonly asking?: string } = {}): boolean {
    if (!this.line) return false;
    const { ref = "", role, label, text } = spot;
    const asking = options.asking?.trim() ?? "";
    this.hands?.pointAt({ ref, role, label });
    this.showAction(`Pointed at ${label ? `"${label}"` : `a ${role}`}`, "done");
    if (options.picture) this.line.frame(options.picture, "pointed");
    const what = `${role} "${label}"${ref ? ` (ref ${ref})` : ""}${options.where ? ` in ${options.where}` : ""}${text && text !== label ? `. It says: ${text.slice(0, POINTED_TEXT)}` : ""}`;
    if (asking) {
      this.set({ lines: [...this.current.lines, { id: `typed-${++this.actionSeq}`, who: "person", text: asking }] });
      this.reflex?.begin();
      this.reflex?.hear(asking, true);
    }
    // Pointing alone says nothing yet: their next words will.
    this.line.tell(`The person points at ${what}${asking ? `\nThe person typed: ${asking}` : ""}`, asking ? { now: true } : { turn: false });
    return true;
  }

  /** Something the model should know: news it should act on, or quiet context. `person`: it is the person's own doing (a tap on a card), so they wait on the answer. */
  tell(text: string, options: { turn?: boolean; person?: boolean } = {}): void {
    const { person, ...told } = options;
    if (person) this.personSpoke();
    if (this.line) this.line.tell(text, told);
    else if (this.current.phase === "reconnecting") this.late.push({ words: text, ...told });
    if (told.turn !== false) this.movedAt = Date.now();
  }

  /** News nobody asked for just now: told at the next quiet moment, never on top of anyone. False when no call is up. What is still held when the call ends is dropped. */
  tellWhenQuiet(news: string): boolean {
    const words = news.trim();
    if (!words || !this.active) return false;
    if (!this.news.length) this.newsSince = Date.now();
    this.news.push(words);
    this.atMoment();
    return true;
  }

  /** Sends one picture on a stream of its own, beside what the call looks at (a camera next to the screen). False when it did not go: too soon after the last, or no line. */
  show(jpeg: string, stream: string): boolean {
    return this.line?.frame(jpeg, stream) ?? false;
  }

  /** `heardAt`: when they said it, for words written down later than that. */
  private personSpoke(heardAt = Date.now()): void {
    this.personAt = Date.now();
    this.askedAt = heardAt;
    this.personWaits = true;
    this.quietTold = false;
  }

  /** Words of theirs were written down, some time after they were said. */
  private personWords(): void {
    this.personVoice.words();
    const { at } = this.personVoice;
    this.personSpoke(Date.now() - at < WORDS_LATE_MAX_MS ? at : Date.now());
  }

  /** Its voice waits here while they speak (hold-voice.ts), so it is heard later than it comes. */
  private isHeld(): boolean {
    return this.held !== undefined && this.ticket?.protocol === "interactions";
  }

  private isStraight(ticket = this.ticket): boolean {
    return this.options.straight === true && ticket?.protocol === "interactions";
  }

  private sounding(): boolean {
    // Only an Interactions line says when its voice falls quiet; a Bidi turn can end on a loud word.
    // A page can still owe sound that was handed on to it: it opens its speakers only once the microphone's prompt is answered.
    return (this.held?.playing() ?? false) || (this.audio?.playing?.() ?? false) || (this.ticket?.protocol === "interactions" && this.current.speaking);
  }

  /** The agent's turn is over: what the person said before it was heard has been answered, unless a tool still works on it. A turn they cut off answers nothing. */
  private agentDone(): void {
    this.agentTurnOpen = false;
    if (!this.running.size && this.agentHeardAt > this.askedAt) this.personWaits = false;
  }

  /** Looks whether held news may go now, and whether the line went quiet. */
  private atMoment(): void {
    if (this.current.phase !== "live" || !this.line || this.over) return;
    const now = Date.now();
    const sounding = this.sounding();
    if (sounding) this.agentAt = now;
    // An Interactions line can close a turn in the middle of a sentence: news is told once the voice that told it has stopped.
    else if (this.telling && !this.agentTurnOpen && !this.held?.held() && this.agentAt > this.telling.at && now - this.agentAt >= SENTENCE_OVER_MS) {
      const { news, at } = this.telling;
      this.telling = undefined;
      // The person spoke, so none of it was played (hold-voice.ts): it is news still.
      if (this.agentHeardAt <= at) {
        if (!this.news.length) this.newsSince = now;
        this.news.unshift(...news);
      }
    }
    // The answer was held, so its turn closed before anyone heard it: it is given once it has played.
    if (this.isHeld() && !sounding && !this.agentTurnOpen) this.agentDone();
    this.tellEnd();
    if (this.leaving && this.leave(this.leaving, now)) return;
    const working = this.running.size > 0 || this.answers.length > 0;
    const { agentAt } = this;
    const personAt = Math.max(this.personAt, this.personVoice.at);
    if (this.news.length) {
      // Before it has taken a turn it owes (the opening, above all) the line is not quiet, it has only not begun.
      const waits = this.personWaits && now - this.personAt < PERSON_WAITS_MS;
      const unanswered = (this.personWaits && working) || (waits && this.agentHeardAt <= this.askedAt);
      const personTurn = waits || (this.options.personAsked?.() ?? false);
      if (newsMayGo({ now, agentTurn: working || this.agentTurnOpen || sounding, personTurn, unanswered, agentAt: Math.max(agentAt, this.movedAt), personAt, since: this.newsSince })) {
        const news = this.news.splice(0);
        return this.tellNews(news);
      }
      // Held behind a turn that never closed it would wait as long as the line does, and behind words of theirs it waits for an answer the agent may never give.
      if (!this.agentTurnOpen && !personTurn && !unanswered) return;
    }
    if (!this.options.onQuietLine || this.quietTold || sounding || working) return;
    // Its turn closed, and nothing was said or handed to it since it was heard: it has finished, and the quiet is the person's. Told now, it would fill it.
    if (!this.agentTurnOpen && this.agentHeardAt > Math.max(this.askedAt, this.movedAt)) return;
    const quietFor = now - Math.max(agentAt, personAt, this.movedAt);
    if (quietFor < LINE_QUIET_MS[this.ticket?.protocol === "interactions" ? "interactions" : "bidi"]) return;
    this.quietTold = true;
    const words = this.options.onQuietLine({ seconds: Math.round(quietFor / 1_000), last: !agentAt && !this.personAt ? "none" : this.personAt > agentAt ? "person" : "agent" });
    if (words) this.tell(words);
  }

  /**
   * One reply has one end for the host, once all of it was heard or dropped: the line closes a reply before what is held of it has played, falls quiet between two
   * phrases and while a tool runs, and each of these passed for the end. `theySpoke`: they say something new, so what comes next is another reply.
   */
  private tellEnd(theySpoke = false): void {
    if (!this.endOwed || this.unanswered.size || this.answers.length || this.sounding()) return;
    if (!this.replyClosed) {
      // The line says it up to 4 s late, and not at all when they go on first (real calls, 2026-12-24). What a tool brought takes longer to begin.
      const spokeAt = Math.max(this.soundAt, this.replyAt);
      const toolSpoken = spokeAt >= this.movedAt;
      if (Date.now() - Math.max(spokeAt, this.movedAt) < (toolSpoken ? (theySpoke ? 0 : TURN_LEFT_OPEN_MS) : LINE_QUIET_MS.interactions)) return;
    }
    this.endOwed = false;
    this.options.onEvent?.({ type: "turn_complete" }, "voice");
  }

  /** Nobody speaks, nothing runs, and nobody waits for a word of the agent's: what a new line has to know is all in the talk so far. */
  private atPause(now: number): boolean {
    if (this.sounding() || this.held?.held() || this.endOwed || this.running.size || this.answers.length || this.late.length) return false;
    if (this.agentTurnOpen && now - this.soundAt < TURN_LEFT_OPEN_MS) return false;
    const owedSince = Math.max(this.askedAt, this.movedAt);
    if (this.agentHeardAt <= owedSince && now - owedSince < PERSON_WAITS_MS) return false;
    return now - Math.max(this.agentAt, this.personAt, this.personVoice.at) >= MOVE_QUIET_MS;
  }

  /** The line will be dropped. True once the call is on its way to another. */
  private leave(leaving: NonNullable<LiveCall["leaving"]>, now: number): boolean {
    const late = now >= leaving.by;
    if (!late && (leaving.busy || now < leaving.from || !this.atPause(now))) return false;
    // A media track belongs to one line at a time, so there the old one goes first.
    if (late || this.line?.carriesSound || leaving.tries >= MOVE_TRIES) {
      void this.reopen(late ? "in time" : "at a pause");
      return true;
    }
    void this.moveOver(leaving);
    return false;
  }

  /**
   * Opens the next line while this one still listens, and changes over once it is up: nobody is cut off, and no word falls between the two. If somebody spoke
   * meanwhile, the new line does not know it: it is closed, and the next pause is tried.
   */
  private async moveOver(leaving: NonNullable<LiveCall["leaving"]>): Promise<void> {
    const { audio, run, lineRun } = this;
    const { lines } = this.current;
    if (!audio) return;
    leaving.busy = true;
    leaving.tries += 1;
    const early: LiveEvent[] = [];
    let mine = -1;
    let dropped = false;
    const stillPause = () => run === this.run && lineRun === this.lineRun && lines === this.current.lines && this.atPause(Date.now());
    try {
      const ticket = await this.options.ticket(lines.slice(-CARRY_LINES), { atPause: true });
      if (!stillPause()) return;
      const line = await this.connect(ticket, audio, {
        event: (event) => (mine < 0 ? void early.push(event) : mine === this.lineRun ? this.onLine(event) : undefined),
        drop: () => (mine < 0 ? void (dropped = true) : mine === this.lineRun ? void this.reopen() : undefined),
      });
      if (dropped || !stillPause()) return line.close();
      this.set({ phase: "reconnecting", speaking: false });
      this.closeLine();
      mine = this.lineRun;
      this.take(ticket, line, mine);
      this.set({ phase: "live" });
      for (const event of early) this.onLine(event);
    } catch (error) {
      this.options.onProblem?.(error);
    } finally {
      leaving.busy = false;
      leaving.from = Date.now() + MOVE_AGAIN_MS;
    }
  }

  /** This much of the voice was dropped because they spoke. News they heard next to nothing of is news still: what is said from here on answers them. */
  private newsUnheard(ms: number): void {
    const { telling } = this;
    if (!telling) return;
    telling.lostMs += ms;
    if (telling.heardMs >= NEWS_HEARD_MS || telling.lostMs <= telling.heardMs || telling.news.every((item) => this.toldAgain.has(item))) return;
    for (const item of telling.news) this.toldAgain.add(item);
    this.telling = undefined;
    if (!this.news.length) this.newsSince = Date.now();
    this.news.unshift(...telling.news);
  }

  private tellNews(news: readonly string[]): void {
    const words = (this.options.newsWords ?? inOneGo)(news);
    this.telling = { news, words, at: Date.now(), heardMs: 0, lostMs: 0 };
    this.tell(words);
  }

  /** Stops every running tool and the hands, without ending the call. */
  stopWork(): void {
    this.reflex?.begin();
    this.hands?.stop();
    for (const { stop } of [...this.running.values(), ...this.outlived]) stop.abort();
  }

  /** Looks at one of the call's eyes, or stops looking (null). Resolves after the first picture, with the reason when there was none. */
  async lookAt(name: string | null): Promise<string | undefined> {
    this.closeEyes();
    const eyesRun = this.eyesRun;
    const source = name ? this.options.eyes?.[name] : undefined;
    if (!name || !source) {
      this.set({ eyes: undefined, eyesProblem: undefined });
      return name ? `There is no ${name} to look at.` : undefined;
    }
    this.eye = source;
    const fit = { step: 0 };
    const once = async (): Promise<string | undefined> => {
      try {
        const taken = await source.frame();
        if (eyesRun !== this.eyesRun) return undefined;
        if (!taken) return "No picture came.";
        const picture = await fitPicture(taken, this.line?.pictureMax, fit);
        if (eyesRun !== this.eyesRun) return undefined;
        // A line that just opened may refuse this one for coming too soon; the next is a second away.
        if (picture !== this.lastPicture && this.line?.frame(picture, name)) this.lastPicture = picture;
        return undefined;
      } catch (error) {
        return messageOf(error, "No picture came.");
      }
    };
    let problem: string | undefined;
    try {
      await source.start?.();
      problem = await once();
    } catch (error) {
      problem = messageOf(error, "It could not start.");
    }
    if (eyesRun !== this.eyesRun) return undefined;
    if (problem) {
      this.closeEyes();
      this.set({ eyes: undefined, eyesProblem: problem });
      return problem;
    }
    this.set({ eyes: name, eyesProblem: undefined });
    void (async () => {
      while (eyesRun === this.eyesRun && this.active) {
        await sleep(this.options.frameEveryMs ?? FRAME_GAP_MS);
        if (eyesRun !== this.eyesRun) return;
        const trouble = await once();
        if (eyesRun === this.eyesRun && trouble !== this.current.eyesProblem) this.set({ eyesProblem: trouble });
      }
    })();
    return undefined;
  }

  private frameSources(): readonly FrameSource[] {
    const { sight = "none" } = this.options;
    return sight === "none" ? [] : [sight].flat();
  }

  private openSight(): void {
    const sources = this.frameSources();
    if (!sources.length) return;
    this.sight = new SightLoop({
      sources,
      everyMs: this.options.frameEveryMs ?? FRAME_GAP_MS,
      send: (jpeg) => this.line?.frame(jpeg, SIGHT_STREAM) ?? false,
      maxChars: () => this.line?.pictureMax,
      onChange: ({ kind, problem }) => {
        if (kind !== this.current.sight || problem !== this.current.sightProblem) this.set({ sight: kind, sightProblem: problem });
        const blind = problem !== undefined;
        if (blind === this.toldBlind || this.current.phase !== "live" || !this.line) return;
        this.toldBlind = blind;
        const words = blind ? cannotSee(problem) : SEES_AGAIN;
        this.sightWords.add(words);
        this.tell(words, { turn: false });
      },
    });
  }

  private closeEyes(): void {
    this.eyesRun += 1;
    this.lastPicture = undefined;
    this.eye?.stop?.();
    this.eye = undefined;
  }

  private async open(carry?: readonly CallLine[], atPause = false): Promise<void> {
    const lineRun = ++this.lineRun;
    const audio = this.audio;
    if (!audio) throw new Error("The call has ended.");
    const ticket = await this.options.ticket(carry, ...(atPause ? [{ atPause }] : []));
    if (lineRun !== this.lineRun) return;
    this.ticket = ticket;
    this.openEars(ticket, lineRun);
    const line = await this.connect(ticket, audio, {
      event: (event) => {
        if (lineRun === this.lineRun) this.onLine(event);
      },
      drop: () => {
        if (lineRun === this.lineRun) void this.goBack();
      },
    });
    if (lineRun !== this.lineRun) return line.close();
    this.line = line;
    this.giveLateWords(line);
    // A new line has seen nothing yet, and was told nothing.
    this.lastPicture = undefined;
    this.toldBlind = false;
  }

  private connect(ticket: LiveTicket, audio: CallAudio, on: { event(event: LiveEvent): void; drop(): void }, again = false): Promise<Line> {
    return openLine({
      ticket,
      createSocket: (url) => this.options.socket?.(url, audio) ?? (new WebSocket(url) as unknown as LiveSocket),
      onEvent: on.event,
      onDrop: on.drop,
      ...(this.isStraight(ticket) ? { deadAfterMs: DEAD_AFTER_MS, onSound: (pcm: ArrayBuffer) => audio.play(pcm, ticket.outputRate, true) } : {}),
      ...(this.options.drawNote ? { drawNote: this.options.drawNote } : {}),
      ...(this.options.cue === false ? { cue: false } : {}),
      ...(again ? { again, connectTimeoutMs: BACK_TIMEOUT_MS } : this.options.connectTimeoutMs ? { connectTimeoutMs: this.options.connectTimeoutMs } : {}),
    });
  }

  /** A line that is up already becomes the call's. */
  private take(ticket: LiveTicket, line: Line, lineRun: number): void {
    this.ticket = ticket;
    this.line = line;
    this.lastPicture = undefined;
    this.toldBlind = false;
    this.openEars(ticket, lineRun);
  }

  private openEars(ticket: LiveTicket, lineRun: number): void {
    if (ticket.earsRefused) this.options.onProblem?.(new Error(`The call goes on without its ears: ${ticket.earsRefused}`));
    if (ticket.ears) void this.listen(ticket.ears, lineRun);
    else this.forEars = undefined;
  }

  /** Opens the ears, and again when they drop. Until then, and when they can not be opened, the voice model's transcript has to do. */
  private async listen(ticket: LiveTicket, lineRun: number, failures = 0): Promise<void> {
    const openedAt = Date.now();
    const again = (error?: unknown) => {
      if (lineRun !== this.lineRun) return;
      this.ears = undefined;
      const failed = Date.now() - openedAt < EARS_STEADY_MS ? failures + 1 : 0;
      if (error) this.options.onProblem?.(error);
      this.forEars = failed < MAX_FAILED_REOPENS ? (this.forEars ?? []) : undefined;
      if (this.forEars) void sleep(500 * failed).then(() => (lineRun === this.lineRun ? this.listen(ticket, lineRun, failed) : undefined));
    };
    try {
      const ears = await openLine({
        ticket,
        createSocket: (url) => new WebSocket(url) as unknown as LiveSocket,
        onEvent: (event) => {
          if (lineRun !== this.lineRun || this.ears !== ears) return;
          if (event.type === "moving") {
            ears.close();
            again();
          } else if (event.type === "transcript" || event.type === "transcript_end") {
            const more = event.type === "transcript" && this.saysMore(event.id, event.text);
            if (more) this.tellEnd(true);
            this.options.onEvent?.(event, "ears");
            if (event.type === "transcript") this.hearing(event.id, event.text, !event.interim, more);
          }
        },
        onDrop: () => again(),
      });
      if (lineRun !== this.lineRun) return ears.close();
      this.ears = ears;
      const before = this.forEars ?? [];
      this.forEars = undefined;
      for (const { pcm } of before) ears.audio(pcm);
    } catch (error) {
      again(error);
    }
  }

  private toEars(pcm: Int16Array): void {
    if (this.ears) return this.ears.audio(pcm);
    if (!this.forEars) return;
    this.forEars.push({ at: Date.now(), ms: (pcm.length / (this.ticket?.inputRate ?? 16_000)) * 1_000, pcm });
    let kept = this.forEars.reduce((total, block) => total + block.ms, 0);
    while (kept > EARS_KEPT_MS) kept -= this.forEars.shift()!.ms;
  }

  /** All that was heard so far of one stretch of talk; it replaces what was written for it before. */
  private hearing(id: string, text: string, over: boolean, more: boolean): void {
    if (more) {
      this.held?.heardWords();
      this.personWords();
    }
    this.turnOver?.heard(text, id);
    this.reflex?.hearing(id, text, over);
    const { lines } = this.current;
    if (this.caption?.id !== id) {
      const last = lines[lines.length - 1];
      this.caption = last?.who === "person" ? { id, line: last.id, before: `${last.text.trimEnd()} ` } : { id, line: id, before: "" };
    }
    const { line, before } = this.caption;
    const shown = { id: line, who: "person" as const, text: before + text };
    this.set({ lines: lines.some((entry) => entry.id === line) ? lines.map((entry) => (entry.id === line ? shown : entry)) : [...lines, shown] });
  }

  /** Whether the ears wrote words they had not: they write a stretch again and again, better understood each time, also once it was answered. */
  private saysMore(id: string, text: string): boolean {
    const count = (said: string) => wordStarts(said).length;
    const { words, longest } = id === this.stretch.id ? this.stretch : { words: 0, longest: "" };
    const now = count(text);
    // They may write what they have in fewer words ("per cent", then "percent"): one added after that is more, the longer text again is not.
    this.stretch = { id, words: now, longest: now >= count(longest) ? text : longest };
    return now > words && text !== longest;
  }

  /** `keepWork`: the call leaves this line by itself, so what runs goes on and is told to the next one. */
  private closeLine(keepWork = false): void {
    this.lineRun += 1;
    this.leaving = undefined;
    this.unanswered.clear();
    this.ears?.close();
    this.ears = undefined;
    this.forEars = [];
    this.caption = undefined;
    this.line?.close();
    this.line = undefined;
    // The work is done and the next line never asked for it: it is told, as what still runs will be.
    if (keepWork) for (const { name, result, picture } of this.answers) if (result !== STARTED) this.late.push(this.lateWords(name, result, picture));
    this.answers = [];
    clearTimeout(this.answersTimer);
    this.agentTurnOpen = this.endOwed = this.replyClosed = false;
    this.inTurn.clear();
    if (keepWork) for (const work of this.running.values()) this.outlived.add(work);
    else {
      for (const { stop } of this.running.values()) stop.abort();
      // A tool that does not stop when told to is not waited for by the next line's.
      this.queue = Promise.resolve();
    }
    this.running.clear();
  }

  /**
   * The line dropped. The interaction is still there, with all of the talk: a new line to it, on the same ticket, and nothing has to be told again. The microphone, the
   * ears, the voice that is still playing (over a WebSocket: a media track ends with its line) and the tools go on meanwhile. Without a network it is tried until Google
   * lets go of the conversation; when Google will not have it, the call goes on with a new one. What the old line may not have brought to the model is given again.
   */
  private async goBack(): Promise<void> {
    if (this.over) return this.line?.carriesSound ? this.finish("ended", "Call ended") : undefined;
    const { ticket, audio, run, lineRun } = this;
    if (this.current.phase !== "live" || !ticket || !audio || !this.isStraight()) return this.reopen();
    const mine = () => run === this.run && lineRun === this.lineRun;
    if (this.line) {
      const unheard = this.line.unheard();
      this.takeBack(unheard);
      this.unheardSince ??= unheard.since;
    }
    this.line = undefined;
    this.goingBack = true;
    this.agentTurnOpen = false;
    this.set({ phase: "reconnecting", speaking: false });
    const until = Math.min(Date.now() + BACK_WITHIN_MS, ticket.expiresAt ? Date.parse(ticket.expiresAt) || Infinity : Infinity);
    for (let failures = 0, refused = 0; refused < MAX_FAILED_REOPENS && Date.now() < until; ) {
      try {
        const line = await this.connect(ticket, audio, { event: (event) => (mine() ? this.onLine(event) : undefined), drop: () => (mine() ? void this.goBack() : undefined) }, true);
        if (!mine()) return line.close();
        this.goingBack = false;
        this.line = line;
        this.giveLateWords(line);
        this.lastPicture = undefined;
        this.set({ phase: "live" });
        // Nobody was heard while the line was down: that was not a silence of theirs.
        this.movedAt = Date.now();
        this.flushAnswers();
        this.tellLate();
        return;
      } catch (error) {
        if (!mine()) return;
        const reached = error instanceof LineRefused && error.reached;
        // Told once that there is no network, not at every try.
        if (reached || !failures) this.options.onProblem?.(error);
        failures += 1;
        if (reached) refused += 1;
        await (this.options.retryDelay ?? ((count) => sleepOrOnline(Math.min(500 * 2 ** (count - 1), BACK_EVERY_MS))))(failures);
        if (!mine()) return;
      }
    }
    this.goingBack = false;
    this.current = { ...this.current, phase: "live" };
    return this.reopen("with its work");
  }

  /** They talk on while the line is down: the next one hears those words first. */
  private giveLateWords(line: Line): void {
    const since = this.unheardSince;
    this.unheardSince = undefined;
    if (since !== undefined && !this.current.muted) line.late(this.micTail.since(since));
  }

  /** What a line that dropped may not have brought to the model, for the next one: answers by their call, news as news, and the rest as it was told. */
  private takeBack({ answers, told }: Unheard): void {
    this.answers = [...answers.filter(({ id }) => !this.answers.some((answer) => answer.id === id)), ...this.answers];
    const { telling } = this;
    if (telling && told.some(({ words }) => words === telling.words)) {
      this.telling = undefined;
      if (!this.news.length) this.newsSince = Date.now();
      this.news.unshift(...telling.news);
    }
    // What it sees may have changed since: the next look tells how it is then.
    if (told.some(({ words }) => this.sightWords.has(words))) this.toldBlind = undefined;
    this.late.unshift(...told.filter(({ words }) => words !== telling?.words && !this.sightWords.has(words)));
  }

  /** Google ended the conversation. What it said last is still on its way to the ear: the call ends when that was heard. */
  private hearOut(): void {
    const { line, run } = this;
    this.over = true;
    line?.linger();
    const until = Date.now() + HEARD_OUT_MS;
    const look = () => {
      if (run !== this.run) return;
      const heard = line?.carriesSound ? !this.current.speaking : !this.audio?.playing?.();
      if (heard || Date.now() >= until) return this.finish("ended", "Call ended");
      setTimeout(look, 100);
    };
    look();
  }

  /** `planned`: the line still works, but not for long: left while nobody waits for a word, or as late as can be. "with its work": it is gone, and what runs goes on. */
  private async reopen(planned?: "in time" | "at a pause" | "with its work"): Promise<void> {
    if (this.current.phase !== "live") return;
    if (this.options.reopen === false) return this.finish("ended", "The call dropped.");
    const run = this.run;
    this.set({ phase: "reconnecting", speaking: false });
    this.closeLine(planned !== undefined);
    if (!this.isStraight()) (this.held ?? this.audio)?.flush();
    // It was saying this when the line dropped, so it goes on with it at once; only the person's own words come before it.
    const cutOff = this.telling?.news;
    this.telling = undefined;
    const theirsFirst = this.personWaits;
    if (cutOff && theirsFirst) {
      if (!this.news.length) this.newsSince = Date.now();
      this.news.unshift(...cutOff);
    }
    for (let failures = 0; ; ) {
      try {
        await this.open(this.current.lines.slice(-CARRY_LINES), planned === "at a pause");
        if (run !== this.run) return;
        // The new line owes its first words, as a call that just began does.
        if (planned !== "at a pause") this.movedAt = Date.now();
        this.personWaits = this.quietTold = false;
        this.set({ phase: "live" });
        if (this.outlived.size) this.tell(stillAtWork([...this.outlived].map(({ name }) => name)), { turn: false });
        this.tellLate();
        if (cutOff && !theirsFirst) this.tellNews(cutOff);
        return;
      } catch (error) {
        if (run !== this.run) return;
        this.options.onProblem?.(error);
        failures += 1;
        if (failures >= MAX_FAILED_REOPENS) return this.finish("failed", "The line dropped and could not be reopened.");
        await (this.options.retryDelay ?? ((count) => (offline() ? sleepOrOnline(OFFLINE_WAIT_MS) : sleep(500 * count))))(failures);
        if (run !== this.run) return;
      }
    }
  }

  private finish(phase: "ended" | "failed", reason: string): void {
    this.run += 1;
    clearInterval(this.moments);
    this.news = [];
    this.late = [];
    this.telling = undefined;
    this.closeEyes();
    this.sight?.stop();
    this.sight = undefined;
    this.stopWork();
    this.outlived.clear();
    this.closeLine();
    void Promise.resolve(this.hands?.options.driver.annotate?.([])).catch((error: unknown) => this.options.onProblem?.(error));
    this.turnOver?.close();
    this.held?.stop();
    this.audio?.stop();
    this.audio = undefined;
    this.set({ phase, reason, speaking: false, eyes: undefined, eyesProblem: undefined, sight: undefined, sightProblem: undefined, actions: this.current.actions.map((action) => (action.status === "running" ? { ...action, status: "failed" as const } : action)) });
    this.options.onEnd?.(this.current);
  }

  /** What comes over the voice line; the voice itself goes by whose turn it is, where the host asked for that. */
  private onLine(event: LiveEvent): void {
    if (!this.held || !this.isHeld()) return this.onEvent(event);
    if (event.type === "transcript" && event.who === "person") this.held.heardWords();
    if (event.type === "turn_complete") this.replyClosed = true;
    else if ((event.type === "audio" && rmsOf(event.pcm) >= AUDIBLE_RMS) || event.type === "tool_calls" || (event.type === "transcript" && event.who === "agent")) this.replyClosed = false;
    if (event.type === "audio" || ((event.type === "transcript" || event.type === "transcript_end") && event.who === "agent")) this.held.voice(event);
    else this.onEvent(event);
  }

  private onEvent(event: LiveEvent): void {
    if (this.ears && (event.type === "transcript" || event.type === "transcript_end") && event.who === "person") return;
    const held = this.isHeld();
    if (held && event.type === "transcript" && event.who === "person" && !event.interim) this.tellEnd(true);
    // The host hears of a held voice as it plays, and of a reply's end once (tellEnd).
    if (!held || (event.type !== "turn_complete" && event.type !== "remote_voice")) this.options.onEvent?.(event, "voice");
    if (held && ((event.type === "audio" && rmsOf(event.pcm) >= AUDIBLE_RMS) || event.type === "tool_calls" || (event.type === "transcript" && event.who === "agent"))) {
      this.endOwed = true;
      this.replyAt = Date.now();
    }
    switch (event.type) {
      case "audio":
        // A voice that was held plays after the line closed its turn, and does not open it again: there the line says when it speaks (remote_voice).
        if (!this.isHeld()) this.agentTurnOpen = true;
        this.soundAt = this.agentAt = Date.now();
        if (rmsOf(event.pcm) >= AUDIBLE_RMS) {
          this.agentHeardAt = this.soundAt;
          if (this.telling) this.telling.heardMs += (event.pcm.byteLength / 2 / (this.ticket?.outputRate ?? 24_000)) * 1_000;
        }
        if (!this.isStraight()) this.audio?.play(event.pcm, this.ticket?.outputRate ?? 24_000, this.ticket?.protocol === "interactions");
        return;
      case "remote_voice":
        this.soundAt = this.agentAt = Date.now();
        // Told of a voice that is held, before anyone hears it: there its sound says when it is heard.
        if (event.speaking && !this.isHeld()) this.agentHeardAt = this.soundAt;
        if (event.speaking) this.agentTurnOpen = true;
        else if (this.ticket?.protocol === "interactions") this.agentDone();
        this.set({ speaking: event.speaking });
        return;
      case "interrupted":
        this.agentTurnOpen = this.endOwed = false;
        if (!this.isStraight()) (this.held ?? this.audio)?.flush();
        this.set({ speaking: false, lines: this.current.lines.map((line, index, all) => (index === all.length - 1 && line.who === "agent" ? { ...line, cut: true as const } : line)) });
        this.flushAnswers();
        return;
      case "transcript":
        if (event.interim) return;
        if (event.who === "person") {
          // Written down already, except its last seconds: a few words may come twice, none is lost.
          this.forEars = this.forEars?.filter((block) => block.at >= Date.now() - MODEL_WRITES_LATE_MS);
          this.personWords();
          this.turnOver?.heard(event.text);
          this.reflex?.hear(event.text);
        } else this.turnOver?.said(event.text);
        this.addWords(event.id, event.who, event.text);
        return;
      case "tool_calls":
        this.startTools(event.calls);
        return;
      case "tool_cancel":
        for (const id of event.ids) {
          if (!this.running.has(id)) continue;
          this.takenBack.add(id);
          this.running.get(id)?.stop.abort();
        }
        return;
      case "turn_complete":
        this.agentDone();
        this.flushAnswers();
        this.tellEnd();
        return;
      case "moving":
        // The server closes this line itself, and goBack follows it to the next.
        if (this.isStraight()) return;
        // Moved at once, it cut off what was being said and left the question unanswered (real calls, 2026-12-24). Without a way to carry the talk on, the line is used until it closes.
        if (this.options.reopen !== false) this.leaving ??= { by: Date.now() + movesWithin(event.leftMs ?? LINE_LEFT_MS), from: 0, tries: 0, busy: false };
        return;
      case "completed":
        if (this.isStraight()) this.hearOut();
        return;
      case "error":
        this.options.onProblem?.(new Error(event.message));
        return;
      case "ready":
      case "transcript_end":
      case "resume_handle":
        return;
    }
  }

  /**
   * Interactions takes each answer as it comes. Bidi says a sentence again when an answer lands mid-turn, or once per answer when several come apart, so there
   * they go together, once the sentence is over and no tool that runs in its turn is left: on the first answer alone it says all of it is done.
   */
  private startTools(calls: readonly ToolCall[]): void {
    const batch = calls.map(({ name }) => name);
    const answers: ToolResult[] = [];
    let left = calls.length;
    for (const call of calls)
      this.startTool(call, batch, (answer) => {
        this.unanswered.delete(call.id);
        if (answer) answers.push(answer);
        left -= 1;
        if (left > 0 && this.ticket?.protocol === "bidi") return;
        this.answersSince = Date.now();
        this.answers.push(...answers.splice(0));
        this.flushAnswers();
      });
  }

  private startTool(call: ToolCall, batch: readonly string[], answered: (answer: ToolResult | undefined) => void): void {
    const controller = new AbortController();
    const running = { name: call.name, stop: controller };
    this.running.set(call.id, running);
    this.unanswered.add(call.id);
    const { run, lineRun } = this;
    const tool = this.tools[call.name];
    if (!tool?.parallel) this.inTurn.add(call.id);
    let started = false;
    const slowAfter = this.ticket?.protocol === "interactions" ? this.options.slowAfterMs?.(call.name) : undefined;
    const slow =
      slowAfter === undefined
        ? undefined
        : setTimeout(() => {
            if (lineRun !== this.lineRun || this.takenBack.has(call.id)) return;
            started = true;
            answered({ id: call.id, name: call.name, result: STARTED });
          }, slowAfter);
    const work = async () => {
      if (lineRun !== this.lineRun && !this.outlived.has(running)) return clearTimeout(slow);
      const action = this.showAction(tool?.doing?.(call.args) ?? call.name.replaceAll("_", " "));
      let result: Record<string, unknown>;
      let picture: string | undefined;
      try {
        const context: ToolContext = { batch, signal: controller.signal, call: this, label: (text) => this.renameAction(action, text), show: (jpeg) => void (picture = jpeg) };
        if (controller.signal.aborted) result = { ok: false, state: "stopped" };
        else if (tool) result = await tool.run(call.args, context);
        else result = (await this.options.otherTool?.(call.name, call.args, context)) ?? { ok: false, error: "There is no such tool." };
      } catch (error) {
        result = { ok: false, error: messageOf(error, "The tool failed.") };
      }
      clearTimeout(slow);
      this.settleAction(action, result.ok !== false && result.success !== false);
      const takenBack = this.takenBack.delete(call.id);
      const late = () => this.lateWords(call.name, result, picture);
      if (lineRun !== this.lineRun) {
        this.outlived.delete(running);
        // It was done all the same, and the line that took over knows nothing of it.
        if (run === this.run && !takenBack) this.late.push(late());
        return this.tellLate();
      }
      this.running.delete(call.id);
      this.inTurn.delete(call.id);
      if (!started) return answered(takenBack ? undefined : { id: call.id, name: call.name, result, ...(picture ? { picture } : {}) });
      if (takenBack) return;
      this.late.push(late());
      this.tellLate();
    };
    if (tool?.parallel) void work();
    else this.queue = this.queue.then(work, work);
  }

  private lateWords(name: string, result: Record<string, unknown>, picture?: string) {
    return { words: this.options.lateWords?.(name, result) ?? `${name} is done: ${JSON.stringify(result)}`, ...(picture ? { picture } : {}) };
  }

  private tellLate(): void {
    if (this.current.phase !== "live" || !this.line) return;
    for (const { words, picture, turn = true, now = false } of this.late.splice(0)) {
      if (picture) this.line.frame(picture, "screen");
      this.quietTold = false;
      this.line.tell(words, { turn, now });
      if (turn) this.movedAt = Date.now();
    }
  }

  private flushAnswers(): void {
    if (!this.answers.length || !this.line || (this.isStraight() && !this.line.open)) return;
    clearTimeout(this.answersTimer);
    if (this.ticket?.protocol === "bidi") {
      if (this.inTurn.size) return;
      const wait = answersWaitMs({ now: Date.now(), turnOpen: this.agentTurnOpen, soundAt: this.soundAt, doneAt: this.answersSince });
      if (wait > 0) return void (this.answersTimer = setTimeout(() => this.flushAnswers(), wait));
    }
    const answers = this.answers;
    this.answers = [];
    this.movedAt = Date.now();
    this.quietTold = this.replyClosed = false;
    const lost = this.line.results(answers);
    // It closed as they were sent: they wait for the next one.
    if (lost.length && this.isStraight() && !this.line.open) return void (this.answers = answers);
    if (lost.length) this.options.onProblem?.(new Error(`These answers did not reach the model: ${answers.filter(({ id }) => lost.includes(id)).map(({ name }) => name).join(", ")}.`));
  }

  /** Pieces of one side's turn become one line. */
  private addWords(id: string, who: Side, text: string): void {
    const { lines } = this.current;
    const last = lines[lines.length - 1];
    const gap = id !== this.wordsFrom && last && !/\s$/.test(last.text) && !/^\s/.test(text) ? " " : "";
    this.wordsFrom = id;
    this.set({ lines: last?.who === who && !last.cut ? [...lines.slice(0, -1), { ...last, text: last.text + gap + text }] : [...lines, { id, who, text: text.trimStart() }] });
  }

  private showAction(text: string, status: CallAction["status"] = "running"): string {
    const id = `a${++this.actionSeq}`;
    this.set({ actions: [...this.current.actions, { id, text, status }].slice(-ACTIONS_KEPT) });
    return id;
  }

  private renameAction(id: string, text: string): void {
    this.set({ actions: this.current.actions.map((action) => (action.id === id ? { ...action, text } : action)) });
  }

  private settleAction(id: string, ok: boolean): void {
    this.set({ actions: this.current.actions.map((action) => (action.id === id ? { ...action, status: ok ? "done" : "failed" } : action)) });
  }

  private showStep(step: HandsStep): void {
    this.showAction(`${step.did.charAt(0).toUpperCase()}${step.did.slice(1)}`, "done");
  }

  private set(patch: { [Key in keyof CallState]?: CallState[Key] | undefined }): void {
    this.current = Object.fromEntries(Object.entries({ ...this.current, ...patch }).filter(([, value]) => value !== undefined)) as unknown as CallState;
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
