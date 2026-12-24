/**
 * A call's sound in any browser page, extension panel or web view: an echo-cancelled microphone cut into 40 ms blocks of 16 kHz PCM, and the voice played without
 * gaps. A model that speaks in turns sends its voice seconds ahead; only a quarter second is handed to the speakers at a time, so it goes quiet at once when the
 * line says that the person cut in. A Duplex voice (`realtime`) yields by itself: it is played as it comes, and when it piles up only silence is left out (catchUp).
 */
import type { CallAudio } from "./call.js";
import { AUDIBLE_RMS, catchUp, rmsOf } from "./pcm.js";

const INPUT_RATE = 16_000;
const BLOCK = 640;
const PLAY_LEAD_S = 0.05;
const PLAY_AHEAD_S = 0.25;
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

export function createWebAudio(options: WebAudioOptions = {}): WebAudio {
  let mic: AudioContext | undefined;
  let player: AudioContext | undefined;
  let microphone: MediaStream | undefined;
  let tap: AudioWorkletNode | undefined;
  let stopped = false;
  let playAt = 0;
  let playing: AudioBufferSourceNode[] = [];
  let waiting: { readonly clip: AudioBuffer; readonly silent: boolean; readonly ms: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pump = () => {
    clearTimeout(timer);
    if (!player || stopped) return;
    while (waiting.length && playAt - player.currentTime <= PLAY_AHEAD_S) {
      const node = player.createBufferSource();
      node.buffer = waiting.shift()?.clip ?? null;
      node.connect(player.destination);
      playAt = Math.max(playAt, player.currentTime + PLAY_LEAD_S);
      node.start(playAt);
      playAt += node.buffer?.duration ?? 0;
      playing.push(node);
      node.onended = () => void (playing = playing.filter((entry) => entry !== node));
    }
    if (waiting.length) timer = setTimeout(pump, Math.max(20, (playAt - player.currentTime - PLAY_AHEAD_S) * 1_000));
  };
  const flush = () => {
    clearTimeout(timer);
    waiting = [];
    playAt = 0;
    for (const node of playing.splice(0)) {
      node.onended = null;
      node.stop();
    }
  };
  const release = () => {
    flush();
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
      await Promise.all([mic.resume(), player.resume()]);
      microphone = await (options.microphone?.() ?? navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } }));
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
    play(pcm, sampleRate, realtime = false) {
      if (!player || stopped || pcm.byteLength < 2) return;
      const samples = new Int16Array(pcm, 0, Math.floor(pcm.byteLength / 2));
      const clip = player.createBuffer(1, samples.length, sampleRate);
      const channel = clip.getChannelData(0);
      for (let index = 0; index < samples.length; index += 1) channel[index] = (samples[index] ?? 0) / 32_768;
      waiting.push({ clip, silent: rmsOf(samples) < AUDIBLE_RMS, ms: clip.duration * 1_000 });
      pump();
      if (realtime) waiting = catchUp(waiting);
    },
    playTrack(track, onLevel) {
      const stream = new MediaStream([track]);
      // Chrome only runs a remote track that an element plays.
      const element = new Audio();
      element.srcObject = stream;
      // oxlint-disable-next-line landmines/no-silent-catch, zygstinct/no-swallowed-catch -- the browser refuses play() while the page has no gesture; the stream attaches and starts when it is allowed
      void element.play().catch(() => undefined);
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
        element.srcObject = null;
      };
    },
    flush,
    playing: () => waiting.length > 0 || playing.length > 0,
    setMuted(muted) {
      // A line that carries the microphone as a media track hears whatever the track carries, so the track itself goes quiet.
      for (const track of microphone?.getAudioTracks() ?? []) track.enabled = !muted;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      release();
    },
  };
}
