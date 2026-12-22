/** The page half of bench/talk.ts: a whole LiveCall in the browser, with recorded speech in place of the microphone. */
import { createDomDriver, drawNoteCard, LiveCall, type LiveTicket, type StepAnswer, type StepQuestion } from "../src/index.js";
declare global {
  interface Window {
    benchDecide(question: StepQuestion): Promise<StepAnswer>;
    benchTicket(): Promise<LiveTicket>;
    benchCall(speech: string, options: { reflex: boolean; tailMs: number; typed?: string }): Promise<unknown>;
    __log: { what: string; at: number }[];
  }
}
const BLOCK = 640;
window.benchCall = async (speech, { reflex, tailMs, typed }) => {
  const bytes = Uint8Array.from(atob(speech), (char) => char.charCodeAt(0));
  const pcm = new Int16Array(bytes.buffer);
  const trace: { at: number; what: string }[] = [];
  const note = (what: string) => trace.push({ at: Date.now(), what });
  let send: ((pcm: Int16Array) => void) | undefined;
  let heardVoice = 0;
  const call = new LiveCall({
    ticket: () => window.benchTicket(),
    audio: () => ({
      start: async (onBlock) => void (send = onBlock),
      play: () => void (heardVoice ||= Date.now()),
      flush: () => note("voice flushed"),
      stop: () => undefined,
    }),
    hands: {
      driver: createDomDriver(),
      decide: (question) => window.benchDecide(question),
      allowChange: () => true,
      onStep: (step) => note(`${step.by}: ${step.did}`),
      reflex: reflex && {
        onDecision: (answer, words, finished) => note(`decided ${answer.next} ${answer.step ? JSON.stringify(answer.step) : ""} p=${answer.confidence.toFixed(2)} changes=${answer.changes.toFixed(2)} ${answer.ms}ms on "${words.trim()}"${finished ? " (finished)" : ""}`),
      },
    },
    drawNote: drawNoteCard,
    onProblem: (error) => note(`problem ${String(error)}`),
  });
  await call.start();
  if (call.getState().phase !== "live") throw new Error(call.getState().reason);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const start = Date.now();
  let lastLoud = 0;
  for (let i = 0; i * BLOCK < pcm.length; i += 1) if (pcm.subarray(i * BLOCK, (i + 1) * BLOCK).some((sample) => Math.abs(sample) > 900)) lastLoud = i + 1;
  if (typed) {
    lastLoud = 0;
    call.type(typed);
  }
  const endAt = start + lastLoud * 40;
  // The microphone goes on after the words, as a person's does: silence, not an ended stream.
  for (let i = 0; start + i * 40 < endAt + tailMs; i += 1) {
    const wait = start + i * 40 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    const block = new Int16Array(BLOCK);
    if (!typed) block.set(pcm.subarray(i * BLOCK, (i + 1) * BLOCK));
    send?.(block);
  }
  const { lines, actions } = call.getState();
  call.end();
  const from = (at: number) => at - endAt;
  return { speechMs: lastLoud * 40, firstVoiceMs: heardVoice ? from(heardVoice) : null, page: window.__log.map(({ what, at }) => ({ what, ms: from(at) })), trace: trace.map(({ what, at }) => ({ what, ms: from(at) })), lines, actions };
};
