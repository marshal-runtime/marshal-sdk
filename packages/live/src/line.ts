/**
 * One open line to a Live model: the socket, what keeps it alive, how often a picture may go up, and how words reach a model that takes no text.
 * A call (call.ts) opens a new line when one drops.
 */
import { cueSound } from "./cue.js";
import { AUDIBLE_RMS, base64FromBytes, createSpeechGate, rmsOf } from "./pcm.js";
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

/** Draws words as a JPEG (base64) for a model that can only be shown them; null where nothing can draw. */
export type DrawNote = (words: string) => string | null | Promise<string | null>;

export interface LineOptions {
  readonly ticket: LiveTicket;
  readonly createSocket: (url: string) => LiveSocket;
  readonly onEvent: (event: LiveEvent) => void;
  /** Not called for a close this side asked for. */
  readonly onDrop: (why: string) => void;
  readonly drawNote?: DrawNote;
  readonly connectTimeoutMs?: number;
  readonly now?: () => number;
}

export interface Line {
  readonly takesText: boolean;
  audio(pcm: Int16Array): void;
  /** Sends a picture unless the stream's last one was under a second ago or it is too long for the line. Says whether it went. */
  frame(base64Jpeg: string, stream?: string): boolean;
  /**
   * Tells the model something mid-call: as text where it takes text, else drawn on its own picture stream, else with the next tool answer. turn: it should act on it,
   * when nobody is talking. now: without waiting for that.
   */
  tell(words: string, options?: { turn?: boolean; now?: boolean }): void;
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
/** The cue waits for this much quiet from both sides, but not for ever. */
const CUE_QUIET_MS = 700;
const CUE_WAIT_MS = 12_000;
const CUE_BLOCK = 640;
const CUE_BLOCK_MS = 40;
/** The model writes the cue down as the person's words; they are not. */
const CUE_HEARD_LATE_MS = 1_500;
/** The cue plays in the microphone's place. This much sound in a row, in a room that was quiet, is the person beginning to speak: a click is shorter. */
const BEGINS_MS = 120;
const ROOM_QUIET_MS = 200;
/** What is kept of the microphone meanwhile, so that they are heard from their first word. */
const ASIDE_MS = 480;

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
  const notes: { jpeg: string; left: number; cue?: "now" | "quiet" | undefined; since: number; again?: true }[] = [];
  const mic = createSpeechGate(now);
  let personAt = -Infinity;
  let agentAt = -Infinity;
  let agentTalks = false;
  let cueTimer: ReturnType<typeof setInterval> | undefined;
  let cueCard: string | undefined;
  let cueUntil = -Infinity;
  let cueWritten = false;
  let aside: Int16Array[] = [];
  let loudMs = 0;
  let roomQuietMs = 0;
  const theirs = new Set<string>();
  const cues = new Set<string>();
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
  const playCue = (jpeg: string) => {
    const sound = cueSound();
    const heard = () => void (cueUntil = now() + (sound.length / CUE_BLOCK) * CUE_BLOCK_MS + CUE_HEARD_LATE_MS);
    // Words that come after a cue that never played are the person's own.
    if (socket.carriesSound) return void socket.play?.(sound).then((started) => (started ? heard() : undefined));
    heard();
    let at = 0;
    clearInterval(cueTimer);
    cueCard = jpeg;
    cueWritten = false;
    aside = [];
    loudMs = 0;
    roomQuietMs = now() - personAt >= CUE_QUIET_MS ? ROOM_QUIET_MS : 0;
    cueTimer = setInterval(() => {
      send(wire.audio(base64FromBytes(sound.subarray(at, at + CUE_BLOCK))));
      lastAudioAt = now();
      at += CUE_BLOCK;
      if (at < sound.length) return;
      endCue(loudMs > 0);
    }, CUE_BLOCK_MS);
  };
  const endCue = (theySpeak: boolean) => {
    clearInterval(cueTimer);
    cueTimer = undefined;
    if (theySpeak) for (const block of aside) if (send(wire.audio(base64FromBytes(block)))) lastAudioAt = now();
    aside = [];
  };
  /** Whether the person begins to speak with this block, while the cue plays or is still to be written down. */
  const begins = (pcm: Int16Array): boolean => {
    const ms = (pcm.length / options.ticket.inputRate) * 1_000;
    if (rmsOf(pcm) < AUDIBLE_RMS) {
      loudMs = 0;
      roomQuietMs += ms;
    } else if (roomQuietMs >= ROOM_QUIET_MS) loudMs += ms;
    else roomQuietMs = 0;
    return loudMs >= BEGINS_MS;
  };
  const pumpNotes = () => {
    clearTimeout(noteTimer);
    const next = notes[0];
    if (!next || closed) return;
    // Said over somebody's words, the cue is lost in them or cuts them off.
    const waits = next.cue === "quiet" && now() - next.since < CUE_WAIT_MS && (agentTalks || now() - Math.max(personAt, agentAt) < CUE_QUIET_MS);
    if (!waits && cueTimer === undefined && frame(next.jpeg, NOTE_STREAM)) {
      if (next.cue) playCue(next.jpeg);
      next.cue = undefined;
      if (--next.left <= 0) notes.shift();
    }
    if (notes.length) noteTimer = setTimeout(pumpNotes, FRAME_GAP_MS / 4);
  };
  const stop = () => {
    closed = true;
    clearInterval(keepAlive);
    clearTimeout(noteTimer);
    clearInterval(cueTimer);
  };
  const dropAgain = () => {
    const at = notes.findIndex(({ again }) => again);
    if (at >= 0) notes.splice(at, 1);
  };
  /** The cue comes back as if the person had said it. */
  const isCue = (event: LiveEvent): boolean => {
    if ((event.type !== "transcript" && event.type !== "transcript_end") || event.who !== "person") return false;
    if (!theirs.has(event.id) && !cues.has(event.id)) {
      const isTheirs = now() >= cueUntil;
      (isTheirs ? theirs : cues).add(event.id);
      if (!isTheirs) cueWritten = true;
      // They said something, and the card is before the model: it needs no cue of its own any more.
      else dropAgain();
    }
    return cues.has(event.id);
  };

  const line: Line = {
    takesText: wire.takesText,
    audio(pcm) {
      micAt = now();
      if (mic(pcm)) personAt = now();
      if (socket.carriesSound) return;
      if (now() < cueUntil) {
        const begun = begins(pcm);
        if (cueTimer !== undefined) {
          aside.push(pcm.slice());
          while ((aside.length - 1) * pcm.length * 1_000 > ASIDE_MS * options.ticket.inputRate) aside.shift();
          if (!begun) return;
          endCue(true);
          cueUntil = now();
          cues.clear();
          // Had it been no words, nothing would ask the model to look at the card.
          dropAgain();
          if (cueCard) notes.push({ jpeg: cueCard, left: 1, cue: "quiet", since: now(), again: true });
          return pumpNotes();
        }
        if (begun && cueWritten) cueUntil = now();
      }
      if (send(wire.audio(base64FromBytes(pcm)))) lastAudioAt = now();
    },
    frame: (jpeg, stream = "screen") => frame(jpeg, stream),
    tell(words, { turn = true, now: atOnce = false } = {}) {
      if (wire.takesText) return void send(wire.say(words, turn));
      const keep = () => void (unshown = [...unshown, words].slice(-6));
      if (!options.drawNote) return keep();
      void Promise.resolve(options.drawNote(turn ? words : `Context only, don't speak about it.\n${words}`)).then(
        (jpeg) => {
          if (!jpeg) return keep();
          notes.push({ jpeg, left: NOTE_REPEATS, since: now(), ...(turn ? { cue: atOnce ? "now" : "quiet" } : {}) });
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
        if (!isCue(event)) options.onEvent(event);
      }
    };
  });
}
