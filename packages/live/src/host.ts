/**
 * The one way to host a live audio call. A surface brings a ticket and tools, and gets a call; the microphone, the voice, the line and going back to it after a drop
 * are the host's, the same everywhere. HOST.md says what a surface may count on, and what it may never do.
 */
import { LiveCall, type CallAudio, type CallState, type LiveCallOptions } from "./call.js";
import type { LiveSocket } from "./line.js";
import { drawNoteCard } from "./note-card.js";
import { createCatchUp } from "./voice-player.js";
import { createWebAudio, type WebAudio, type WebAudioOptions } from "./web-audio.js";
import { createRtcSocket } from "./webrtc.js";
import type { LiveEvent } from "./wire.js";

/** Microphone and speaker of a platform that has no web audio (a Mac app). It plays every piece it is given, once and in order. */
export interface VoiceDevice {
  /** Opens the microphone, echo-cancelled, and hands on 40 ms blocks of 16 kHz mono PCM. */
  start(onBlock: (pcm: Int16Array) => void): Promise<void>;
  play(pcm: ArrayBuffer, sampleRate: number): void;
  /** How long a piece given now would wait for the ones before it. */
  behindMs(): number;
  /** Whether there is voice, not only silence, still to be heard. */
  playing(): boolean;
  /** Drops what was not heard: when gemini-4-live says it was interrupted. Never called on gemini-live-duplex-1. */
  flush(): void;
  stop(): void;
}

type HostsOwn = "audio" | "socket" | "notOverThem" | "askTurnOver" | "unheardWords" | "straight" | "onEnd" | "onProblem" | "onEvent";

export interface HostOptions extends Omit<LiveCallOptions, HostsOwn>, WebAudioOptions {
  readonly on?: {
    /** Every change of what a screen shows. */
    readonly state?: (state: CallState) => void;
    readonly end?: (state: CallState) => void;
    readonly problem?: (error: unknown) => void;
    /** What comes over the line, for a trace. The voice itself is not in it. */
    readonly event?: (event: Exclude<LiveEvent, { type: "audio" }>) => void;
  };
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
  const keep = createCatchUp();
  return {
    start: (onBlock) => device.start(onBlock),
    play: (pcm, sampleRate) => (keep(pcm, sampleRate, device.behindMs()) ? device.play(pcm, sampleRate) : undefined),
    behindMs: () => device.behindMs(),
    playing: () => device.playing(),
    flush: () => device.flush(),
    stop: () => device.stop(),
  };
};

/** Makes a call. `start()` belongs in the click that asks for it: a browser lets sound begin only there. */
export function hostCall({ on = {}, device, transport, tapUrl, microphone, ...options }: HostOptions): HostedCall {
  let protocol: string | undefined;
  let audio: CallAudio | undefined;
  let carried: CallSound["transport"] | undefined;
  const problem = (error: unknown) => on.problem?.(error);
  const call = new LiveCall({
    drawNote: drawNoteCard,
    ...options,
    straight: true,
    ticket: async (...asked) => {
      const ticket = await options.ticket(...asked);
      protocol = ticket.protocol;
      return ticket;
    },
    audio: () => (audio = device ? deviceAudio(device) : createWebAudio({ ...(tapUrl ? { tapUrl } : {}), ...(microphone ? { microphone } : {}) })),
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
  return Object.assign(call, {
    sound: () => (!carried || !call.active ? undefined : { transport: carried, ...(carried === "websocket" ? { behindMs: Math.round(audio?.behindMs?.() ?? 0) } : {}) }),
  });
}
