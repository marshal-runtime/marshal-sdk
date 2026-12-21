/**
 * One open line to a Live model: the socket, what keeps it alive, how often a picture may go up, and how words reach a model that takes no text.
 * A call (call.ts) opens a new line when one drops.
 */
import { base64FromBytes, createSpeechGate } from "./pcm.js";
import { createWire, type LiveEvent, type LiveTicket, type ToolResult } from "./wire.js";

/** The part of WebSocket a line uses; webrtc.ts gives the same surface over a peer connection. */
export interface LiveSocket {
  readonly readyState: number;
  binaryType: BinaryType;
  /** The microphone and voice travel as media tracks, not messages. */
  readonly carriesSound?: boolean;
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
  /** Sends a picture unless the stream's last one was under a second ago. Says whether it went. */
  frame(base64Jpeg: string, stream?: string): boolean;
  /** Tells the model something mid-call: as text where it takes text, else drawn on its own picture stream, else with the next tool answer. */
  tell(words: string, options?: { turn?: boolean }): void;
  results(results: readonly ToolResult[]): void;
  close(): void;
}

const OPEN = 1;
const CONNECT_TIMEOUT_MS = 15_000;
/** The Interactions API silently drops a stream's pictures sent faster than one a second. */
export const FRAME_GAP_MS = 1_050;
/** A quiet WebSocket line is dropped after 60 s, and the model hears time pass only through sound. */
const SILENCE_EVERY_MS = 250;
const SILENCE = new Uint8Array(3_200);
const NOTE_STREAM = "notes";
/** A note's picture is repeated so the model reliably reads it, then never again: an old note must not come back later in the call. */
const NOTE_REPEATS = 2;

export function openLine(options: LineOptions): Promise<Line> {
  const now = options.now ?? Date.now;
  const wire = createWire(options.ticket);
  const socket = options.createSocket(wire.url);
  socket.binaryType = "arraybuffer";
  const decoder = new TextDecoder();
  const speech = createSpeechGate(now);
  const silence = base64FromBytes(SILENCE);
  const lastFrameAt = new Map<string, number>();
  let closed = false;
  let speaking = false;
  let lastAudioAt = now();
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  const notes: { jpeg: string; left: number }[] = [];
  let unshown: string[] = [];

  const send = (message: Record<string, unknown> | null): boolean => {
    if (!message || closed || socket.readyState !== OPEN) return false;
    try {
      socket.send(JSON.stringify(message));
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
  const pumpNotes = () => {
    clearTimeout(noteTimer);
    const next = notes[0];
    if (!next || closed) return;
    if (frame(next.jpeg, NOTE_STREAM) && --next.left <= 0) notes.shift();
    if (notes.length) noteTimer = setTimeout(pumpNotes, FRAME_GAP_MS / 4);
  };
  const stop = () => {
    closed = true;
    clearInterval(keepAlive);
    clearTimeout(noteTimer);
  };

  const line: Line = {
    takesText: wire.takesText,
    audio(pcm) {
      if (socket.carriesSound) return;
      if (send(wire.audio(base64FromBytes(pcm)))) lastAudioAt = now();
    },
    frame: (jpeg, stream = "screen") => frame(jpeg, stream),
    tell(words, { turn = true } = {}) {
      if (wire.takesText) return void send(wire.say(words, turn));
      const keep = () => void (unshown = [...unshown, words].slice(-6));
      if (!options.drawNote) return keep();
      void Promise.resolve(options.drawNote(turn ? words : `Context only, don't speak about it.\n${words}`)).then(
        (jpeg) => {
          if (!jpeg) return keep();
          notes.push({ jpeg, left: NOTE_REPEATS });
          pumpNotes();
        },
        keep,
      );
    },
    results(results) {
      if (!results.length) return;
      const told = unshown;
      unshown = [];
      const [first, ...rest] = results as [ToolResult, ...ToolResult[]];
      for (const message of wire.results(told.length ? [{ ...first, result: { ...first.result, while_we_talked: told } }, ...rest] : results)) send(message);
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
              if (now() - lastAudioAt >= SILENCE_EVERY_MS && send(wire.audio(silence))) lastAudioAt = now();
            }, SILENCE_EVERY_MS / 2);
          resolve(line);
          continue;
        }
        if (event.type === "audio") {
          const loud = speech(event.pcm);
          if (loud !== speaking) {
            speaking = loud;
            options.onEvent({ type: "remote_voice", speaking });
          }
          if (!loud) continue;
        }
        options.onEvent(event);
      }
    };
  });
}
