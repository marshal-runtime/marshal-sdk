/**
 * A call's sound in any browser page, extension panel or web view: an echo-cancelled microphone cut into 40 ms blocks of 16 kHz PCM, and the voice played as it
 * comes (voice-player.ts).
 */
import type { CallAudio } from "./call.js";
import { createVoicePlayer, type VoiceOutput, type VoicePlayer } from "./voice-player.js";

const INPUT_RATE = 16_000;
const BLOCK = 640;
const TAP = `class Tap extends AudioWorkletProcessor{process(i){const c=i[0]&&i[0][0];if(c)this.port.postMessage(c.slice(0));return true}}registerProcessor("live-mic",Tap)`;

export interface WebAudio extends CallAudio {
  /** The open microphone, for a line that carries it as a media track. */
  readonly microphone: MediaStream | undefined;
  /** For a line that connected before there was a microphone: resolves with it once the person allows one; undefined when none is coming. */
  microphoneLater?(): Promise<MediaStream | undefined>;
  /** Plays a voice that arrives as a media track, and reports its loudness; returns how to stop it. */
  playTrack(track: MediaStreamTrack, onLevel: (rms: number) => void): () => void;
}

export interface WebAudioOptions {
  /** Pages that forbid blob: scripts (an extension's) give the address of a file holding micTapSource. */
  readonly tapUrl?: string;
  /** A host that picks the microphone itself (not a phone's Continuity mic, say) opens it here; the default is the system's, echo-cancelled. */
  readonly microphone?: () => Promise<MediaStream>;
}

export const micTapSource = TAP;

/** Plays into `into`: the speakers, or a track that goes into a call. */
export function speakers(context: AudioContext, into: AudioNode = context.destination): VoiceOutput {
  const started = new Set<AudioBufferSourceNode>();
  return {
    now: () => context.currentTime * 1_000,
    start(pcm, sampleRate, at) {
      const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
      const clip = context.createBuffer(1, samples.length, sampleRate);
      const channel = clip.getChannelData(0);
      for (let index = 0; index < samples.length; index += 1) channel[index] = (samples[index] ?? 0) / 32_768;
      const node = context.createBufferSource();
      node.buffer = clip;
      node.connect(into);
      node.start(at / 1_000);
      started.add(node);
      node.onended = () => void started.delete(node);
    },
    drop() {
      for (const node of started) {
        node.onended = null;
        node.stop();
      }
      started.clear();
    },
  };
}

/** What tells that the person is back at the page: only then may a browser let sound begin again. */
const GESTURES = ["pointerdown", "keydown", "touchend", "visibilitychange"] as const;
const PAUSED_TOLD_MS = 1_000;
const page = globalThis as { addEventListener?: Window["addEventListener"]; removeEventListener?: Window["removeEventListener"] };

export function createWebAudio(options: WebAudioOptions = {}, onProblem?: (error: unknown) => void): WebAudio {
  let mic: AudioContext | undefined;
  let player: AudioContext | undefined;
  let microphone: MediaStream | undefined;
  let tap: AudioWorkletNode | undefined;
  let stopped = false;
  let muted = false;
  let voice: VoicePlayer | undefined;
  const elements = new Set<HTMLAudioElement>();
  let pausedTimer: ReturnType<typeof setTimeout> | undefined;
  let pausedTold = false;

  /** A phone call, another app or a device change pauses a page's sound ("interrupted" on iOS), and nothing starts it again by itself. */
  const asleep = () => [mic, player].some((context) => context?.state === "suspended" || (context?.state as string) === "interrupted") || [...elements].some(({ paused }) => paused);
  const wake = () => {
    if (stopped || !asleep()) return;
    // Refused until the browser allows it: the next gesture or change of state asks again.
    // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- told below, once, when the sound stays away
    for (const context of [mic, player]) if (context?.state !== "running") void context?.resume().catch(() => undefined);
    // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- same
    for (const element of elements) if (element.paused) void element.play().catch(() => undefined);
  };
  const soundChanged = () => {
    wake();
    clearTimeout(pausedTimer);
    pausedTimer = setTimeout(() => {
      if (stopped || !asleep()) return void (pausedTold = false);
      if (!pausedTold) onProblem?.(new Error("The browser has paused the sound of this call. It goes on with the next click or key."));
      pausedTold = true;
    }, PAUSED_TOLD_MS);
  };

  // A line that carries the microphone as a media track hears whatever the track carries, so the track itself goes quiet.
  const quieten = () => {
    for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
  };
  const flush = () => voice?.flush();
  const release = () => {
    flush();
    clearTimeout(pausedTimer);
    for (const gesture of GESTURES) page.removeEventListener?.(gesture, wake, true);
    if (mic) mic.onstatechange = null;
    if (player) player.onstatechange = null;
    if (tap) tap.port.onmessage = null;
    for (const track of microphone?.getTracks() ?? []) track.stop();
    // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- closing an audio context that is already closed fails, and nothing is left to do
    void mic?.close().catch(() => undefined);
    // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- same: already closed
    void player?.close().catch(() => undefined);
  };

  return {
    get microphone() {
      return microphone;
    },
    async start(onBlock) {
      // Made before the first await: a phone only lets a tap start sound.
      mic = new AudioContext();
      player = new AudioContext();
      voice = createVoicePlayer(speakers(player));
      mic.onstatechange = player.onstatechange = soundChanged;
      for (const gesture of GESTURES) page.addEventListener?.(gesture, wake, true);
      await Promise.all([mic.resume(), player.resume()]);
      microphone = await (options.microphone?.() ?? navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }));
      // Muted while the person was still being asked for it: it opens muted.
      quieten();
      if (stopped) return release();
      const url = options.tapUrl ?? URL.createObjectURL(new Blob([TAP], { type: "text/javascript" }));
      try {
        await mic.audioWorklet.addModule(url);
      } finally {
        if (!options.tapUrl) URL.revokeObjectURL(url);
      }
      tap = new AudioWorkletNode(mic, "live-mic");
      mic.createMediaStreamSource(microphone).connect(tap);
      const ratio = mic.sampleRate / INPUT_RATE;
      let held = new Float32Array(0);
      let offset = 0;
      let block = new Int16Array(BLOCK);
      let filled = 0;
      tap.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        const input = new Float32Array(held.length + data.length);
        input.set(held);
        input.set(data, held.length);
        let at = offset;
        // The mean of the samples each output one covers, so what is above 8 kHz does not fold back as noise.
        for (; at + ratio <= input.length; at += ratio) {
          const from = Math.floor(at);
          const to = Math.max(from + 1, Math.floor(at + ratio));
          let sum = 0;
          for (let index = from; index < to; index += 1) sum += input[index] ?? 0;
          block[filled++] = Math.max(-1, Math.min(1, sum / (to - from))) * 32_767;
          if (filled === BLOCK) {
            onBlock(block);
            block = new Int16Array(BLOCK);
            filled = 0;
          }
        }
        const used = Math.floor(at);
        held = input.slice(used);
        offset = at - used;
      };
    },
    play(pcm, sampleRate, realtime) {
      if (!stopped) voice?.play(pcm, sampleRate, realtime);
    },
    playTrack(track, onLevel) {
      const stream = new MediaStream([track]);
      // Chrome only runs a remote track that an element plays.
      const element = new Audio();
      element.autoplay = true;
      element.srcObject = stream;
      elements.add(element);
      element.onpause = soundChanged;
      // The browser refuses play() while the page has no gesture.
      void element.play().catch(soundChanged);
      const analyser = player?.createAnalyser();
      if (player && analyser) player.createMediaStreamSource(stream).connect(analyser);
      const samples = new Float32Array(analyser?.fftSize ?? 0);
      const levels = setInterval(() => {
        if (!analyser) return;
        analyser.getFloatTimeDomainData(samples);
        onLevel(Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length));
      }, 100);
      return () => {
        clearInterval(levels);
        elements.delete(element);
        element.onpause = null;
        element.srcObject = null;
      };
    },
    flush,
    playing: () => voice?.playing() ?? false,
    behindMs: () => voice?.behindMs() ?? 0,
    setMuted(next) {
      muted = next;
      quieten();
    },
    stop() {
      if (stopped) return;
      stopped = true;
      release();
    },
  };
}
