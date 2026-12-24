/** The page half of bench/stops.ts: a whole call, and every 40 ms how loud the microphone is and how loud the voice reaches the speakers. */
import { createRtcSocket, createWebAudio, drawNoteCard, LiveCall, rmsOf, type LiveSocket, type LiveTicket, type WebAudio } from "../src/index.js";
declare global {
  interface Window {
    benchTicket(): Promise<LiveTicket>;
    benchStops(options: { rtc: boolean; news: string; lastMs: number }): Promise<unknown>;
  }
}
window.benchStops = async ({ rtc, news, lastMs }) => {
  // What a page plays through its graph is heard at the context's end, so that is where it is measured.
  let speakers: AnalyserNode | undefined;
  const connect = AudioNode.prototype.connect as (this: AudioNode, to: AudioNode) => AudioNode;
  AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode) {
    // One for the page's player, kept running by its own way to the speakers.
    if (to instanceof AudioDestinationNode) {
      if (speakers?.context !== this.context) {
        speakers = this.context.createAnalyser();
        speakers.fftSize = 1024;
        connect.call(speakers, to);
      }
      return connect.call(this, speakers);
    }
    return connect.call(this, to);
  } as typeof AudioNode.prototype.connect;
  const wave = new Float32Array(1024);
  let track = 0;
  let mic = 0;
  const arrivals: number[] = [];
  const web = createWebAudio();
  const audio: WebAudio = {
    get microphone() {
      return web.microphone;
    },
    start: (onBlock) =>
      web.start((block) => {
        mic = rmsOf(block) / 32_768;
        onBlock(block);
      }),
    play: (pcm, rate) => {
      arrivals.push(Date.now());
      received += pcm.byteLength / 2 / rate;
      web.play(pcm, rate);
    },
    playTrack: (arrived, onLevel) =>
      web.playTrack(arrived, (rms) => {
        track = rms;
        onLevel(rms);
      }),
    flush: () => web.flush(),
    playing: () => web.playing(),
    stop: () => web.stop(),
  };
  // Every kind of message the server sends, by when it came: what this core does not act on shows here too.
  const raw: { at: number; type: string }[] = [];
  const watch = (socket: LiveSocket): LiveSocket => {
    queueMicrotask(() => {
      const inner = socket.onmessage;
      socket.onmessage = (event) => {
        const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
        const { event_type: type = "?" } = JSON.parse(text) as { event_type?: string };
        if (type !== "output.audio.append" && type !== "output.transcript.delta" && type !== "remote_voice") raw.push({ at: Date.now(), type });
        inner?.(event);
      };
    });
    return socket;
  };
  let received = 0;
  const said: { at: number; who: string; text: string }[] = [];
  const problems: string[] = [];
  let toldAt = 0;
  const events: { at: number; type: string }[] = [];
  const call = new LiveCall({
    ticket: () => window.benchTicket(),
    audio: () => audio,
    socket: (url: string) => watch(rtc ? createRtcSocket(url, audio) : (new WebSocket(url) as unknown as LiveSocket)),
    drawNote: drawNoteCard,
    newsWords: (items) => {
      toldAt = Date.now();
      return `News for the person, tell them now in one short sentence: ${items.join(" ")}`;
    },
    onProblem: (error) => problems.push(String(error).slice(0, 200)),
    onEvent: (event) => {
      if (event.type === "transcript" && !event.interim) said.push({ at: Date.now(), who: event.who, text: event.text });
      if (event.type === "interrupted" || event.type === "remote_voice") events.push({ at: Date.now(), type: event.type === "remote_voice" ? `voice ${event.speaking}` : event.type });
    },
  });
  // What the browser itself holds back of the voice on a media track.
  let peer: RTCPeerConnection | undefined;
  const Peer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends Peer {
    constructor(settings?: RTCConfiguration) {
      super(settings);
      peer = this;
    }
  };
  await call.start();
  const { phase, reason } = call.getState();
  if (phase !== "live") throw new Error(`${phase}: ${reason}`);
  const from = Date.now();
  if (news) call.tellWhenQuiet(news);
  const samples: number[][] = [];
  const timer = setInterval(() => {
    speakers?.getFloatTimeDomainData(wave);
    const played = Math.sqrt(wave.reduce((sum, value) => sum + value * value, 0) / wave.length);
    samples.push([Date.now() - from, Number(mic.toFixed(3)), Number((rtc ? track : played).toFixed(3)), Number(received.toFixed(2))]);
  }, 40);
  const buffer: number[][] = [];
  // A machine whose sound clock runs slow would show as a voice held back.
  const clock = new AudioContext();
  const clockFrom = [Date.now(), clock.currentTime] as const;
  const stats = setInterval(() => {
    void peer?.getStats().then((report) =>
      report.forEach((entry) => {
        if (entry.type === "inbound-rtp" && entry.kind === "audio") buffer.push([Date.now() - from, entry.bytesReceived, entry.jitterBufferDelay, entry.jitterBufferEmittedCount, entry.jitterBufferTargetDelay ?? 0, entry.packetsReceived ?? 0]);
        if (entry.type === "candidate-pair" && entry.nominated) buffer.push([Date.now() - from, -1, entry.currentRoundTripTime ?? 0]);
      }),
    );
  }, 200);
  await new Promise((resolve) => setTimeout(resolve, lastMs));
  clearInterval(stats);
  const clockRate = (clock.currentTime - clockFrom[1]) / ((Date.now() - clockFrom[0]) / 1_000);
  clearInterval(timer);
  call.end();
  const gaps = arrivals.slice(1).map((at, index) => ({ at: at - from, gap: at - (arrivals[index] ?? at) })).filter(({ gap }) => gap > 200);
  return { clockRate, newsToldAt: toldAt ? toldAt - from : undefined, samples, buffer, problems, gaps, raw: raw.map(({ at, type }) => ({ at: at - from, type })), events: events.map(({ at, type }) => ({ at: at - from, type })), said: said.map((entry) => ({ ...entry, at: entry.at - from })) };
};
