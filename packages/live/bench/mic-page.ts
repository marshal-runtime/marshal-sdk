/** The page half of bench/mic.ts: a whole LiveCall with the page's own microphone and speaker, over a WebSocket or over WebRTC. */
import { createDomDriver, createRtcSocket, createWebAudio, drawNoteCard, LiveCall, type LiveTicket, type StepAnswer, type StepQuestion, type WebAudio } from "../src/index.js";
declare global {
  interface Window {
    benchDecide(question: StepQuestion): Promise<StepAnswer>;
    benchTicket(): Promise<LiveTicket>;
    benchMic(options: { rtc: boolean; lastMs: number; typed?: string }): Promise<unknown>;
    __log: { what: string; at: number }[];
  }
}
window.benchMic = async ({ rtc, lastMs, typed }) => {
  const trace: { at: number; what: string }[] = [];
  const note = (what: string) => trace.push({ at: Date.now(), what });
  const web = createWebAudio();
  let loudAt = 0;
  let blocks = 0;
  let voiceAt = 0;
  const audio: WebAudio = {
    get microphone() {
      return web.microphone;
    },
    start: (onBlock) =>
      web.start((block) => {
        blocks += 1;
        if (block.some((sample) => Math.abs(sample) > 900)) loudAt = Date.now();
        onBlock(block);
      }),
    play: (pcm, rate) => {
      voiceAt ||= Date.now();
      web.play(pcm, rate);
    },
    playTrack: (track, onLevel) =>
      web.playTrack(track, (rms) => {
        if (rms > 0.012) voiceAt ||= Date.now();
        onLevel(rms);
      }),
    flush: () => web.flush(),
    stop: () => web.stop(),
  };
  const call = new LiveCall({
    ticket: () => window.benchTicket(),
    audio: () => audio,
    ...(rtc ? { socket: (url: string) => createRtcSocket(url, audio) } : {}),
    hands: { driver: createDomDriver(), decide: (question) => window.benchDecide(question), allowChange: () => true, onStep: (step) => note(`${step.by}: ${step.did}`) },
    drawNote: drawNoteCard,
    onProblem: (error) => note(`problem ${String(error)}`),
  });
  await call.start();
  const { phase, reason } = call.getState();
  if (phase !== "live") throw new Error(`${phase}: ${reason}`);
  note("live");
  if (typed) {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    loudAt = Date.now();
    call.type(typed);
  }
  const typedAt = loudAt;
  await new Promise((resolve) => setTimeout(resolve, lastMs));
  const { lines, actions } = call.getState();
  call.end();
  const endAt = typed ? typedAt : loudAt;
  const from = (at: number) => at - endAt;
  return { blocks, voiceMs: voiceAt ? from(voiceAt) : null, page: window.__log.map(({ what, at }) => ({ what, ms: from(at) })), trace: trace.map(({ what, at }) => ({ what, ms: from(at) })), lines, actions };
};
