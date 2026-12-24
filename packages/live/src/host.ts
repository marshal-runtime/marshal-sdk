/**
 * The one way to host a live audio call. A surface brings a ticket and tools, and gets a call; the microphone, the voice, the line and going back to it after a drop
 * are the host's, the same everywhere. HOST.md says what a surface may count on, and what it may never do.
 */
import { LiveCall, type CallAudio, type CallState, type CallTool, type LiveCallOptions, type ToolContext } from "./call.js";
import type { LiveSocket } from "./line.js";
import { drawNoteCard } from "./note-card.js";
import type { Sight } from "./sight.js";
import { createVoicePlayer } from "./voice-player.js";
import { createWebAudio, type WebAudio, type WebAudioOptions } from "./web-audio.js";
import { createRtcSocket } from "./webrtc.js";
import type { LiveEvent } from "./wire.js";

/** Microphone and speaker of a platform that has no web audio (a Mac app). The host hands it the voice at most a quarter second ahead. */
export interface VoiceDevice {
  /** Opens the microphone, echo-cancelled, and hands on 40 ms blocks of 16 kHz mono PCM. */
  start(onBlock: (pcm: Int16Array) => void): Promise<void>;
  /** Plays a piece right after the one before it. */
  play(pcm: ArrayBuffer, sampleRate: number): void;
  /** Drops what was not heard: when gemini-4-live says it was interrupted, and at the end of a call. Never during a call on gemini-live-duplex-1. */
  flush(): void;
  stop(): void;
}

type HostsOwn = "audio" | "socket" | "notOverThem" | "askTurnOver" | "unheardWords" | "straight" | "onEnd" | "onProblem" | "onEvent" | "tools" | "otherTool";
export type HostedTool = CallTool<HostedCall>;
export type HostedToolContext = ToolContext<HostedCall>;

export interface HostOptions extends Omit<LiveCallOptions, HostsOwn | "sight">, WebAudioOptions {
  /** Who supplies a picture a second of what the person is looking at. "none" for a call that is not about a screen: the server's instructions then say that it sees nothing. */
  readonly sight: Sight;
  readonly tools?: Readonly<Record<string, HostedTool>>;
  /** Runs every tool not in `tools` (a host whose tools live on a server). */
  readonly otherTool?: (name: string, args: Record<string, unknown>, context: HostedToolContext) => Promise<Record<string, unknown>>;
  readonly on?: {
    /** Every change of what a screen shows. */
    readonly state?: (state: CallState) => void;
    readonly end?: (state: CallState) => void;
    readonly problem?: (error: unknown) => void;
    /** What comes over the line, for a trace. The voice itself is not in it. */
    readonly event?: (event: Exclude<LiveEvent, { type: "audio" }>) => void;
  };
}

/** What a platform brings that a page does not. Not for a surface: it reaches the sound (internal.ts). */
export interface Platform {
  readonly device?: VoiceDevice;
  /** "websocket" where WebRTC exists needs a number that was measured at the speaker (HOST.md). */
  readonly transport?: "websocket";
}

export interface CallSound {
  readonly transport: "webrtc" | "websocket";
  /** How far behind the line the voice is heard. Not known over WebRTC, where the browser plays it. */
  readonly behindMs?: number;
}

export type HostedCall = Pick<LiveCall, "start" | "end" | "setMuted" | "type" | "tell" | "tellWhenQuiet" | "pointed" | "show" | "lookAt" | "stopWork" | "getState" | "subscribe" | "active"> & {
  /** What the sound does now, for a log or a check. */
  sound(): CallSound | undefined;
};

const deviceAudio = (device: VoiceDevice): CallAudio => {
  const voice = createVoicePlayer({ now: Date.now, start: (pcm, sampleRate) => device.play(pcm, sampleRate), drop: () => device.flush() });
  return {
    start: (onBlock) => device.start(onBlock),
    play: voice.play,
    behindMs: voice.behindMs,
    playing: voice.playing,
    flush: voice.flush,
    stop() {
      voice.flush();
      device.stop();
    },
  };
};

/** Makes a call. `start()` belongs in the click that asks for it: a browser lets sound begin only there. */
export const hostCall = (options: HostOptions): HostedCall => hostCallOn(options, {});

/** The same call on a platform with sound of its own (the Mac app), or on a line of the caller's choice. */
export function hostCallOn({ on = {}, tapUrl, microphone, tools, otherTool, ...options }: HostOptions, { device, transport }: Platform): HostedCall {
  let protocol: string | undefined;
  let audio: CallAudio | undefined;
  let carried: CallSound["transport"] | undefined;
  const problem = (error: unknown) => on.problem?.(error);
  // A tool is handed the call a surface has, not the one that holds the sound.
  const known = (context: ToolContext): HostedToolContext => ({ ...context, call: hosted });
  const call = new LiveCall({
    drawNote: drawNoteCard,
    ...options,
    ...(tools
      ? {
          tools: Object.fromEntries(
            Object.entries(tools).map(([name, tool]): [string, CallTool] => [
              name,
              { ...(tool.parallel ? { parallel: true } : {}), ...(tool.doing ? { doing: (args) => tool.doing?.(args) ?? name } : {}), run: (args, context) => tool.run(args, known(context)) },
            ]),
          ),
        }
      : {}),
    ...(otherTool ? { otherTool: (name, args, context) => otherTool(name, args, known(context)) } : {}),
    straight: true,
    ticket: async (...asked) => {
      const ticket = await options.ticket(...asked);
      protocol = ticket.protocol;
      return ticket;
    },
    audio: () => (audio = device ? deviceAudio(device) : createWebAudio({ ...(tapUrl ? { tapUrl } : {}), ...(microphone ? { microphone } : {}) }, problem)),
    socket: (url, sound) => {
      const rtc = protocol === "interactions" && !device && transport !== "websocket" && typeof RTCPeerConnection === "function";
      carried = rtc ? "webrtc" : "websocket";
      return rtc ? createRtcSocket(url, sound as WebAudio, problem) : (new WebSocket(url) as unknown as LiveSocket);
    },
    onProblem: problem,
    onEnd: (state) => on.end?.(state),
    onEvent: (event) => (event.type === "audio" ? undefined : on.event?.(event)),
  });
  if (on.state) call.subscribe(() => on.state?.(call.getState()));
  const hosted: HostedCall = {
    start: () => call.start(),
    end: (reason) => call.end(reason),
    setMuted: (muted) => call.setMuted(muted),
    type: (text) => call.type(text),
    tell: (text, how) => call.tell(text, how),
    tellWhenQuiet: (news) => call.tellWhenQuiet(news),
    pointed: (spot, how) => call.pointed(spot, how),
    show: (jpeg, stream) => call.show(jpeg, stream),
    lookAt: (name) => call.lookAt(name),
    stopWork: () => call.stopWork(),
    getState: () => call.getState(),
    subscribe: (listener) => call.subscribe(listener),
    get active() {
      return call.active;
    },
    sound: () => (!carried || !call.active ? undefined : { transport: carried, ...(carried === "websocket" ? { behindMs: Math.round(audio?.behindMs?.() ?? 0) } : {}) }),
  };
  return hosted;
}
