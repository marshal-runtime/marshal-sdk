/**
 * One open line to a Live model: the socket, what keeps it alive, how often a picture may go up, and how words reach a model that takes no text.
 * A call (call.ts) opens a new line when one drops.
 */
import { CUE_WORDS, cueSound, type Cue } from "./cue.js";
import { base64FromBytes, createSpeechGate } from "./pcm.js";
import { createWire, type LiveEvent, type LiveTicket, type ToolResult } from "./wire.js";

/** The part of WebSocket a line uses; webrtc.ts gives the same surface over a peer connection. */
export interface LiveSocket {
  readonly readyState: number;
  binaryType: BinaryType;
  /** The microphone and voice travel as media tracks, not messages. */
  readonly carriesSound?: boolean;
  /** Most bytes one message can have. A longer one is not sent, and whoever sends it is told. */
  readonly messageMax?: number;
  /** With carriesSound: plays 16 kHz sound into the call in place of the microphone. Resolves when it starts; false when it could not. */
  play?(sound: Int16Array): Promise<boolean>;
  send(data: string): void;
  close(code?: number): void;
  onopen: ((event: Event) => void) | null;
  onmessage: ((event: MessageEvent) => void) | null;
  onclose: ((event: CloseEvent) => void) | null;
  onerror: ((event: Event) => void) | null;
}

/** Draws words as a JPEG (base64) for a model that can only be shown them; null where nothing can draw. `alone` is drawn instead where the words don't fit the line at full size. */
export type DrawNote = (words: string, alone?: string) => string | null | Promise<string | null>;

export interface LineOptions {
  readonly ticket: LiveTicket;
  readonly createSocket: (url: string) => LiveSocket;
  readonly onEvent: (event: LiveEvent) => void;
  /** Not called for a close this side asked for. */
  readonly onDrop: (why: string) => void;
  readonly drawNote?: DrawNote;
  /**
   * false: no spoken cue is played in the microphone's place, so the person loses no words to it. A card is only shown: at once, three times, with the one before it
   * underneath. The model's instructions must tell it to act on a new one.
   */
  readonly cue?: boolean;
  readonly connectTimeoutMs?: number;
  readonly now?: () => number;
}

export interface Line {
  readonly takesText: boolean;
  /** The microphone and voice travel as media tracks, which only one line at a time can have. */
  readonly carriesSound: boolean;
  /** Until when what the model writes as the person's is taken for the last spoken cue, coming back; long ago when none was played. */
  cueUntil(): number;
  audio(pcm: Int16Array): void;
  /** Sends a picture unless the stream's last one was under a second ago or it is too long for the line. Says whether it went. */
  frame(base64Jpeg: string, stream?: string): boolean;
  /**
   * Tells the model something mid-call: as text where it takes text, else drawn on its own picture stream, else with the next tool answer. turn: it should act on it,
   * when nobody is talking. now: as soon as the agent itself is not talking. missed: the words are what the person said and the model missed; they go as `now` does, but
   * only if `still` holds as their card goes up, and `gone` is told once it has.
   */
  tell(words: string, options?: { turn?: boolean; now?: boolean; missed?: { still(): boolean; gone(waitedMs: number): void } }): void;
  /** Answers the model's calls. One too long for the line goes as an error that says so, for the model waits for every answer. Returns the calls whose own answer did not go. */
  results(results: readonly ToolResult[]): string[];
  close(): void;
}

const OPEN = 1;
const TOO_LONG = { ok: false, error: "The answer was too long for this call and was left out. What was asked for may have been done. Ask for less at a time." };
const encoder = new TextEncoder();
const CONNECT_TIMEOUT_MS = 15_000;
/** The Interactions API silently drops a stream's pictures sent faster than one a second. */
export const FRAME_GAP_MS = 1_050;
/**
 * A quiet WebSocket line is dropped after 60 s, and the model hears time pass only through sound: a muted or missing microphone is made up for with as much silence
 * as time went by. With 100 ms of it for every 250 the voice came in pieces, 200 ms in every 500 (real calls, 2026-12-24).
 */
const SILENCE_EVERY_MS = 250;
/** Timers of a page in the background run late: this much is made up for at once, no more. */
const SILENCE_MOST_MS = 2_000;
const NOTE_STREAM = "notes";
/** A note's picture is repeated so the model reliably reads it, then never again: an old note must not come back later in the call. */
const NOTE_REPEATS = 2;
/** Without the cue the picture is all that tells of the news: shown twice, each card alone, he passed over 6 of 21 that came while nobody spoke (real calls, 2026-12-24). */
const SHOWN_TIMES = 3;
const NOTE_HEADING = "APP NOTE";
const forMemory = (words: string): string => `Context only, don't speak about it.\n${words}`;
/** The cue waits for this much quiet from both sides, but not for ever. */
const CUE_QUIET_MS = 700;
const CUE_WAIT_MS = 12_000;
/** What the person typed waits longer: a cue 12 s after it, in the middle of a story he went on telling, was passed over 2 of 2 times (real calls, 2026-12-24). */
const TYPED_WAIT_MS = 60_000;
/**
 * Missed words wait this long at least. When he took nothing of a first sentence in he often starts a sentence of his own all the same ("I'll look into that"): within 0.8 s
 * of the ears' end in 12 of 17 real calls (2026-12-24). A card sent at once met it; after this he is heard to speak, and the card gets his next pause.
 */
const MISSED_WAIT_MS = 1_000;
const CUE_BLOCK = 640;
const CUE_BLOCK_MS = 40;
/** The model writes the cue down as the person's words; they are not. */
const CUE_HEARD_LATE_MS = 1_500;
/** Where the first so many words of a text end; its whole length when it has no more than those. */
const endOfWords = (text: string, count: number): number => [...text.matchAll(/\S+/g)].slice(0, count).reduce((_, word) => word.index + word[0].length, 0);

export function openLine(options: LineOptions): Promise<Line> {
  const now = options.now ?? Date.now;
  const wire = createWire(options.ticket);
  const socket = options.createSocket(wire.url);
  socket.binaryType = "arraybuffer";
  const decoder = new TextDecoder();
  const speech = createSpeechGate(now);
  const silence = (ms: number) => base64FromBytes(new Uint8Array(Math.round((Math.min(ms, SILENCE_MOST_MS) * options.ticket.inputRate) / 1_000) * 2));
  const lastFrameAt = new Map<string, number>();
  let closed = false;
  let speaking = false;
  let lastAudioAt = now();
  /** When the microphone last handed on sound, and when the silence was last looked after. */
  let micAt = Number.NEGATIVE_INFINITY;
  let tickedAt = now();
  let micFirstUntil = 0;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  const notes: { jpeg: string; left: number; cue?: Cue | undefined; since: number; missed?: { still(): boolean; gone(waitedMs: number): void } | undefined }[] = [];
  const mic = createSpeechGate(now);
  let personAt = -Infinity;
  let agentAt = -Infinity;
  let agentTalks = false;
  let cueTimer: ReturnType<typeof setInterval> | undefined;
  let cueUntil = -Infinity;
  const theirs = new Set<string>();
  /** The transcripts that began with a cue: how many words it has, what the model has written there so far, and whether the person's own words came after it. */
  const cues = new Map<string, { words: number; written: string; past: boolean }>();
  let cueWords = 0;
  let unshown: string[] = [];

  const fits = (raw: string): boolean => socket.messageMax === undefined || encoder.encode(raw).length <= socket.messageMax;
  const send = (message: Record<string, unknown> | null): boolean => {
    if (!message || closed || socket.readyState !== OPEN) return false;
    const raw = JSON.stringify(message);
    if (!fits(raw)) return false;
    try {
      socket.send(raw);
      return true;
    // oxlint-disable-next-line zygstinct/no-swallowed-catch -- a socket that is shut cannot send: the answer is false (the caller reads it), not a throw
    } catch {
      return false;
    }
  };
  const frame = (jpeg: string, stream: string): boolean => {
    const at = now();
    if (at - (lastFrameAt.get(stream) ?? -Infinity) < FRAME_GAP_MS) return false;
    if (!send(wire.frame(jpeg, stream))) return false;
    lastFrameAt.set(stream, at);
    return true;
  };
  const playCue = (cue: Cue) => {
    const sound = cueSound(cue);
    cueWords = CUE_WORDS[cue];
    const heard = () => void (cueUntil = now() + (sound.length / CUE_BLOCK) * CUE_BLOCK_MS + CUE_HEARD_LATE_MS);
    // Words that come after a cue that never played are the person's own.
    if (socket.carriesSound) return void socket.play?.(sound).then((started) => (started ? heard() : undefined));
    heard();
    let at = 0;
    clearInterval(cueTimer);
    cueTimer = setInterval(() => {
      send(wire.audio(base64FromBytes(sound.subarray(at, at + CUE_BLOCK))));
      lastAudioAt = now();
      at += CUE_BLOCK;
      if (at < sound.length) return;
      clearInterval(cueTimer);
      cueTimer = undefined;
    }, CUE_BLOCK_MS);
  };
  const pumpNotes = () => {
    clearTimeout(noteTimer);
    const next = notes[0];
    if (!next || closed) return;
    // Said over somebody's words, the cue is lost in them or cuts them off.
    // That goes for the agent's own voice too: what is typed while he speaks gets its turn at his next pause, not in the middle of his sentence.
    const agentSpeaks = agentTalks || speaking;
    const waits = next.cue !== undefined && now() - next.since < (next.cue === "news" ? CUE_WAIT_MS : TYPED_WAIT_MS) && (agentSpeaks || (next.cue === "news" && now() - Math.max(personAt, agentAt) < CUE_QUIET_MS));
    const early = next.missed !== undefined && now() - next.since < MISSED_WAIT_MS;
    if (next.missed?.still() === false) notes.shift();
    else if (!waits && !early && cueTimer === undefined && frame(next.jpeg, NOTE_STREAM)) {
      if (next.cue) playCue(next.cue);
      next.missed?.gone(now() - next.since);
      next.cue = next.missed = undefined;
      if (--next.left <= 0) notes.shift();
    }
    if (notes.length) noteTimer = setTimeout(pumpNotes, FRAME_GAP_MS / 4);
  };
  /** cue: false. The card that is up now, the last one to act on, and what to keep in mind that waits until a card to act on has been shown. */
  let card: { jpeg: string; left: number; act: boolean } | undefined;
  let before: string | undefined;
  let quietNext: string | undefined;
  let asked = 0;
  const newest = { act: 0, quiet: 0 };
  const showCard = () => {
    clearTimeout(noteTimer);
    if (!card || closed) return;
    const wait = FRAME_GAP_MS - (now() - (lastFrameAt.get(NOTE_STREAM) ?? -Infinity));
    if (wait <= 0 && frame(card.jpeg, NOTE_STREAM) && --card.left <= 0) {
      card = quietNext === undefined ? undefined : { jpeg: quietNext, left: SHOWN_TIMES, act: false };
      quietNext = undefined;
    }
    if (card) noteTimer = setTimeout(showCard, wait > 0 ? wait : FRAME_GAP_MS);
  };
  const tellShown = (draw: DrawNote, words: string, turn: boolean, keep: () => void) => {
    const kind = turn ? "act" : "quiet";
    const order = (asked += 1);
    const text = !turn ? forMemory(words) : before === undefined ? words : `${words}\n\n${NOTE_HEADING}\n${before}`;
    if (turn) before = words;
    void Promise.resolve(text === words ? draw(text) : draw(text, turn ? words : undefined)).then((jpeg) => {
      if (!jpeg) return keep();
      // Drawn later than the one that came after it.
      if (order < newest[kind]) return;
      newest[kind] = order;
      if (!turn && card?.act) return void (quietNext = jpeg);
      card = { jpeg, left: SHOWN_TIMES, act: turn };
      showCard();
    }, keep);
  };
  const stop = () => {
    closed = true;
    clearInterval(keepAlive);
    clearTimeout(noteTimer);
    clearInterval(cueTimer);
  };
  /**
   * The cue comes back as if the person had said it: null. The model may write what the person says next in the same transcript (1 of 349 recorded calls,
   * 2026-12-25): the words after the cue's own are theirs.
   */
  const withoutCue = (event: LiveEvent): LiveEvent | null => {
    if ((event.type !== "transcript" && event.type !== "transcript_end") || event.who !== "person" || theirs.has(event.id)) return event;
    let cue = cues.get(event.id);
    if (!cue) {
      if (now() >= cueUntil) {
        theirs.add(event.id);
        return event;
      }
      cues.set(event.id, (cue = { words: cueWords, written: "", past: false }));
    }
    if (event.type === "transcript_end") return cue.past ? event : null;
    const written = cue.written + event.text;
    const own = written.slice(Math.max(cue.written.length, endOfWords(written, cue.words)));
    if (!event.interim) cue.written = written;
    if (!own.trim()) return null;
    cue.past = true;
    return { ...event, text: own };
  };

  const line: Line = {
    takesText: wire.takesText,
    carriesSound: socket.carriesSound === true,
    cueUntil: () => cueUntil,
    audio(pcm) {
      micAt = now();
      if (mic(pcm)) personAt = now();
      if (socket.carriesSound || cueTimer !== undefined) return;
      if (send(wire.audio(base64FromBytes(pcm)))) lastAudioAt = now();
    },
    frame: (jpeg, stream = "screen") => frame(jpeg, stream),
    tell(words, { turn = true, now: atOnce = false, missed } = {}) {
      if (wire.takesText) return void send(wire.say(words, turn));
      const keep = () => void (unshown = [...unshown, words].slice(-6));
      if (!options.drawNote) return keep();
      if (options.cue === false) return tellShown(options.drawNote, words, turn, keep);
      // A busy page takes a second or more to draw a card: for missed words that is part of their wait, not on top of it.
      const toldAt = now();
      void Promise.resolve(options.drawNote(turn ? words : forMemory(words))).then(
        (jpeg) => {
          if (!jpeg) return keep();
          notes.push({ jpeg, left: NOTE_REPEATS, since: missed ? toldAt : now(), ...(turn ? { cue: missed ? "said" : atOnce ? "typed" : "news", missed } : {}) });
          pumpNotes();
        },
        keep,
      );
    },
    results(results) {
      if (!results.length) return [];
      // Where an answer can't carry a picture, it goes up just before the answer that speaks of it.
      if (!wire.takesText) for (const { picture } of results) if (picture) frame(picture, "screen");
      const carried = (answer: ToolResult) => wire.results([answer]).every((message) => fits(JSON.stringify(message)));
      const lost = results.filter((answer) => !carried(answer)).map(({ id }) => id);
      const answers = results.map((answer) => (lost.includes(answer.id) ? { id: answer.id, name: answer.name, result: TOO_LONG } : answer));
      const [first, ...rest] = answers as [ToolResult, ...ToolResult[]];
      const telling = { ...first, result: { ...first.result, while_we_talked: unshown } };
      const tells = unshown.length > 0 && carried(telling);
      const sent = wire.results(tells ? [telling, ...rest] : answers).map(send);
      if (sent.includes(false)) return results.map(({ id }) => id);
      if (tells) unshown = [];
      return lost;
    },
    close() {
      if (closed) return;
      send(wire.bye);
      stop();
      socket.onmessage = null;
      socket.onclose = null;
      socket.onerror = null;
      try {
        socket.close(1000);
      // oxlint-disable-next-line zygstinct/no-swallowed-catch -- closing a socket that is already closed has nothing left to do
      } catch {
        // Already closed.
      }
    },
  };

  return new Promise<Line>((resolve, reject) => {
    let ready = false;
    const refuse = (why: string) => {
      if (ready || closed) return;
      clearTimeout(timeout);
      line.close();
      reject(new Error(why));
    };
    const timeout = setTimeout(() => refuse("The call took too long to connect."), options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    socket.onopen = () => {
      if (!send(wire.hello)) refuse("The line failed to open.");
    };
    socket.onerror = () => refuse("The line failed to open.");
    socket.onclose = ({ code, reason }) => {
      const why = `The line closed (${code}${reason ? ` ${reason}` : ""}).`;
      if (!ready) return refuse(why);
      if (closed) return;
      stop();
      options.onDrop(why);
    };
    socket.onmessage = ({ data }) => {
      const raw = typeof data === "string" ? data : data && typeof data === "object" && "byteLength" in data ? decoder.decode(data as ArrayBuffer) : null;
      if (raw === null) return;
      let message: unknown;
      try {
        message = JSON.parse(raw);
      // oxlint-disable-next-line zygstinct/no-swallowed-catch -- a frame that is not JSON is not ours to read; the line goes on
      } catch {
        return;
      }
      for (const event of wire.parse(message)) {
        if (closed) return;
        if (event.type === "ready") {
          ready = true;
          clearTimeout(timeout);
          if (!socket.carriesSound)
            keepAlive = setInterval(() => {
              // The page stood still while its microphone was on: what the owner said meanwhile waits behind this timer. Silence put before it would make every later word late.
              if (now() - tickedAt >= SILENCE_EVERY_MS && micAt >= tickedAt - SILENCE_EVERY_MS) micFirstUntil = now() + SILENCE_EVERY_MS / 2;
              tickedAt = now();
              if (tickedAt < micFirstUntil) return;
              const missing = now() - lastAudioAt;
              if (missing >= SILENCE_EVERY_MS && send(wire.audio(silence(missing)))) lastAudioAt = now();
            }, SILENCE_EVERY_MS / 2);
          resolve(line);
          continue;
        }
        if (event.type === "audio") {
          const loud = speech(event.pcm);
          if (loud) agentAt = now();
          if (loud !== speaking) {
            speaking = loud;
            options.onEvent({ type: "remote_voice", speaking });
          }
          if (!loud) continue;
        }
        if (event.type === "remote_voice") {
          agentTalks = event.speaking;
          agentAt = now();
        }
        const told = withoutCue(event);
        if (told) options.onEvent(told);
      }
    };
  });
}
