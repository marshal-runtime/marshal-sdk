/**
 * The two protocols Google's Live models speak, behind one set of events, so nothing above this file knows which model a call is on:
 * - "interactions" (gemini-live-duplex-1): the server creates the interaction, the client attaches with a one-use token. JSON arrives as binary
 *   frames. The model takes no text once the call is open.
 * - "bidi" (gemini-4-live): BidiGenerateContentConstrained with a one-use token that already holds the setup.
 * And "ears" (gemini-3.5-transcribe-live): only writes down what it hears, on a line of its own beside the call's.
 * Nothing here reads meaning out of what is said.
 */
import { bytesFromBase64 } from "./pcm.js";

export type Side = "person" | "agent";

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ToolResult {
  readonly id: string;
  readonly name: string;
  readonly result: Record<string, unknown>;
  /** What the screen shows after the tool ran, base64 JPEG. */
  readonly picture?: string;
}

export type LiveEvent =
  | { type: "ready" }
  | { type: "audio"; pcm: ArrayBuffer }
  /** The voice plays outside this client (a WebRTC track); only its start and end are known here. */
  | { type: "remote_voice"; speaking: boolean }
  | { type: "interrupted" }
  /** interim: everything heard so far of words still being said, replaced by the next text of the same id. */
  | { type: "transcript"; id: string; who: Side; text: string; interim: boolean }
  | { type: "transcript_end"; id: string; who: Side }
  | { type: "tool_calls"; calls: ToolCall[] }
  | { type: "tool_cancel"; ids: string[] }
  | { type: "turn_complete" }
  | { type: "resume_handle"; handle: string }
  /** The server is about to drop this line: open another. leftMs: how long it still works, where the server says so. */
  | { type: "moving"; leftMs?: number }
  /** The conversation is over on the server: there is nothing to go back to. */
  | { type: "completed" }
  | { type: "error"; message: string };

/** What a server hands a client to open one line. It carries no key. */
export interface LiveTicket {
  readonly protocol: "interactions" | "bidi" | "ears";
  readonly model: string;
  readonly socketUrl: string;
  readonly token: string;
  readonly interactionId?: string;
  readonly inputRate: number;
  readonly outputRate: number;
  readonly expiresAt?: string;
  /**
   * A second line that only writes down what the person says. The voice model's own transcript loses words (measured 2026-12-22: five plays of one recording, each
   * with other words gone), and hands that act on it write half an item; this one had every word, and sooner.
   */
  readonly ears?: LiveTicket;
  /** Why there is no such line when one was asked for. */
  readonly earsRefused?: string;
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : "");
/** Its timeLeft is a protobuf Duration: "300s", "4.5s". */
const goingAway = (goAway: unknown): LiveEvent => {
  const seconds = isRecord(goAway) ? /^(\d+(?:\.\d+)?)s$/.exec(text(goAway.timeLeft))?.[1] : undefined;
  return { type: "moving", ...(seconds === undefined ? {} : { leftMs: Number(seconds) * 1_000 }) };
};

export interface Wire {
  /** Whether the model accepts text while the call is open. */
  readonly takesText: boolean;
  readonly url: string;
  readonly hello: Json;
  parse(message: unknown): LiveEvent[];
  audio(base64: string): Json;
  frame(base64Jpeg: string, stream: string): Json;
  /** turn: the model should act on it now; otherwise it is only context. */
  say(words: string, turn: boolean): Json | null;
  results(results: readonly ToolResult[]): Json[];
  readonly bye: Json | null;
}

export function createWire(ticket: LiveTicket): Wire {
  return ticket.protocol === "interactions" ? interactionsWire(ticket) : ticket.protocol === "ears" ? earsWire(ticket) : bidiWire(ticket);
}

let utterances = 0;
/**
 * Twice a second all that was said since the last pause comes again, better understood; after a pause it comes one last time. Only the fact of that last one is
 * used, never its words: it is written anew, and for "Search for Dana Levi" it read "I'm just a language model and can't help with that" (2 of 3 calls, 2026-12-22).
 */
function earsWire(ticket: LiveTicket): Wire {
  const { url, hello, audio } = bidiWire(ticket);
  let open: { id: string; words: string } | undefined;
  return {
    takesText: false,
    url,
    hello,
    audio,
    bye: null,
    frame: () => ({}),
    say: () => null,
    results: () => [],
    parse(message) {
      if (!isRecord(message)) return [];
      const out: LiveEvent[] = [];
      if (message.setupComplete !== undefined) out.push({ type: "ready" });
      if (message.goAway !== undefined) out.push(goingAway(message.goAway));
      const content = isRecord(message.serverContent) ? message.serverContent : {};
      const words = isRecord(content.interimInputTranscription) ? text(content.interimInputTranscription.text).trim() : "";
      if (words) {
        open = { id: open?.id ?? `ears-${++utterances}`, words };
        out.push({ type: "transcript", id: open.id, who: "person", text: words, interim: true });
      }
      if (content.inputTranscription !== undefined && open) {
        out.push({ type: "transcript", id: open.id, who: "person", text: open.words, interim: false }, { type: "transcript_end", id: open.id, who: "person" });
        open = undefined;
      }
      return out;
    },
  };
}

/** Who says each piece of writing that is open. A second line to the same interaction goes on with one the first line opened, and does not say again whose it is. */
const openSides = new WeakMap<LiveTicket, Map<string, Side>>();

function interactionsWire(ticket: LiveTicket): Wire {
  const sides = openSides.get(ticket) ?? new Map<string, Side>();
  openSides.set(ticket, sides);
  return {
    takesText: false,
    url: `${ticket.socketUrl}?auth_token=${encodeURIComponent(ticket.token)}`,
    hello: { event_type: "interaction.connect", id: ticket.interactionId ?? "" },
    bye: { event_type: "interaction.complete" },
    audio: (data) => ({ event_type: "input.audio.append", data }),
    frame: (data, stream) => ({ event_type: "input.video.append", data, mime_type: "image/jpeg", stream_id: stream }),
    say: () => null,
    results: (results) => results.map(({ id, name, result }) => ({ event_type: "function_result", call_id: id, name, result })),
    parse(message) {
      if (!isRecord(message)) return [];
      const id = text(message.transcript_id);
      switch (message.event_type) {
        case "interaction.connected":
          return [{ type: "ready" }];
        case "output.audio.append":
          return text(message.data) ? [{ type: "audio", pcm: bytesFromBase64(text(message.data)) }] : [];
        case "remote_voice":
          return [{ type: "remote_voice", speaking: message.speaking === true }];
        case "output.interrupted":
          return [{ type: "interrupted" }];
        case "output.transcript.start":
          if (id && (message.source === "user" || message.source === "model")) sides.set(id, message.source === "user" ? "person" : "agent");
          return [];
        case "output.transcript.delta": {
          const who = sides.get(id);
          return who && text(message.text) ? [{ type: "transcript", id, who, text: text(message.text), interim: message.transcription_type === "interim" }] : [];
        }
        case "output.transcript.stop": {
          const who = sides.get(id);
          sides.delete(id);
          return who ? [{ type: "transcript_end", id, who }] : [];
        }
        case "function_call":
          return text(message.call_id) && text(message.name)
            ? [{ type: "tool_calls", calls: [{ id: text(message.call_id), name: text(message.name), args: isRecord(message.arguments) ? message.arguments : {} }] }]
            : [];
        case "interaction.status_update":
          return message.status === "idle" ? [{ type: "turn_complete" }] : [];
        case "interaction.requires_reconnection":
          return [{ type: "moving" }];
        case "interaction.completed":
          return [{ type: "completed" }];
        case "error":
          return [{ type: "error", message: text(isRecord(message.error) ? message.error.message : message.error) || "The line failed." }];
        default:
          return [];
      }
    },
  };
}

function bidiWire(ticket: LiveTicket): Wire {
  // Bidi names no transcript: a piece belongs to the open line of its side, which the other side or the turn's end closes.
  let seq = 0;
  const open: Partial<Record<Side, string>> = {};
  const piece = (who: Side, words: string): LiveEvent[] => {
    const out: LiveEvent[] = [];
    const other: Side = who === "person" ? "agent" : "person";
    const ended = open[other];
    if (ended) {
      out.push({ type: "transcript_end", id: ended, who: other });
      delete open[other];
    }
    const id = (open[who] ??= `t${++seq}`);
    out.push({ type: "transcript", id, who, text: words, interim: false });
    return out;
  };
  const closeAll = (): LiveEvent[] =>
    (["person", "agent"] as const).flatMap((who) => {
      const id = open[who];
      delete open[who];
      return id ? [{ type: "transcript_end" as const, id, who }] : [];
    });
  return {
    takesText: true,
    url: `${ticket.socketUrl}?access_token=${encodeURIComponent(ticket.token)}`,
    hello: { setup: { model: ticket.model.startsWith("models/") ? ticket.model : `models/${ticket.model}` } },
    bye: null,
    audio: (data) => ({ realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${ticket.inputRate}` } } }),
    frame: (data) => ({ realtimeInput: { video: { data, mimeType: "image/jpeg" } } }),
    say: (words, turn) => ({ clientContent: { turns: [{ role: "user", parts: [{ text: words }] }], turnComplete: turn } }),
    // One message for all of them: an answer each made the model take a turn per answer and repeat itself.
    results: (results) => (results.length ? [{ toolResponse: { functionResponses: results.map(({ id, name, result, picture }) => ({ id, name, response: result, ...(picture ? { parts: [{ inlineData: { data: picture, mimeType: "image/jpeg" } }] } : {}) })) } }] : []),
    parse(message) {
      if (!isRecord(message)) return [];
      const out: LiveEvent[] = [];
      if (message.setupComplete !== undefined) out.push({ type: "ready" });
      const content = message.serverContent;
      if (isRecord(content)) {
        if (content.interrupted === true) out.push({ type: "interrupted" });
        if (isRecord(content.inputTranscription) && text(content.inputTranscription.text)) out.push(...piece("person", text(content.inputTranscription.text)));
        const parts = isRecord(content.modelTurn) && Array.isArray(content.modelTurn.parts) ? content.modelTurn.parts : [];
        for (const part of parts) if (isRecord(part) && isRecord(part.inlineData) && text(part.inlineData.data)) out.push({ type: "audio", pcm: bytesFromBase64(text(part.inlineData.data)) });
        if (isRecord(content.outputTranscription) && text(content.outputTranscription.text)) out.push(...piece("agent", text(content.outputTranscription.text)));
        if (content.turnComplete === true) out.push(...closeAll(), { type: "turn_complete" });
      }
      if (isRecord(message.toolCall) && Array.isArray(message.toolCall.functionCalls)) {
        const calls = message.toolCall.functionCalls.flatMap((call): ToolCall[] => (isRecord(call) && text(call.id) && text(call.name) ? [{ id: text(call.id), name: text(call.name), args: isRecord(call.args) ? call.args : {} }] : []));
        if (calls.length) out.push({ type: "tool_calls", calls });
      }
      if (isRecord(message.toolCallCancellation) && Array.isArray(message.toolCallCancellation.ids)) out.push({ type: "tool_cancel", ids: message.toolCallCancellation.ids.filter((id) => typeof id === "string") });
      if (isRecord(message.sessionResumptionUpdate) && message.sessionResumptionUpdate.resumable === true && text(message.sessionResumptionUpdate.newHandle)) out.push({ type: "resume_handle", handle: text(message.sessionResumptionUpdate.newHandle) });
      if (message.goAway !== undefined) out.push(goingAway(message.goAway));
      return out;
    },
  };
}
