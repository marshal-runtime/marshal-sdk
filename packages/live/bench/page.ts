/** The page half of bench/talk.ts: a whole call in the browser, with recorded speech in place of the microphone. */
import { createDomDriver, Hands, openLine, Reflex, type LiveSocket, type LiveTicket, type StepAnswer, type StepQuestion } from "../src/index.js";
declare global {
  interface Window {
    benchDecide(question: StepQuestion): Promise<StepAnswer>;
    benchCall(ticket: LiveTicket, speech: string, options: { reflex: boolean; tailMs: number }): Promise<unknown>;
    __log: { what: string; at: number }[];
  }
}
window.benchCall = async (ticket, speech, { reflex: withReflex, tailMs }) => {
  const bytes = Uint8Array.from(atob(speech), (char) => char.charCodeAt(0));
  const pcm = new Int16Array(bytes.buffer);
  const trace: { at: number; what: string }[] = [];
  const note = (what: string) => trace.push({ at: Date.now(), what });
  const hands = new Hands({ driver: createDomDriver(), decide: (question) => window.benchDecide(question), allowChange: () => true, onStep: (step) => note(`${step.by}: ${step.did}`) });
  const reflex = new Reflex({ hands, onDecision: (answer, words, finished) => note(`decided ${answer.next} ${answer.step ? JSON.stringify(answer.step) : ""} p=${answer.confidence.toFixed(2)} changes=${answer.changes.toFixed(2)} ${answer.ms}ms on "${words.trim()}"${finished ? " (finished)" : ""}`), onProblem: (error) => note(`problem ${String(error)}`) });
  const line = await openLine({
    ticket,
    createSocket: (url) => new WebSocket(url) as unknown as LiveSocket,
    onDrop: note,
    onEvent(event) {
      if (event.type === "transcript" && event.who === "person" && !event.interim && withReflex) reflex.hear(event.text);
      if (event.type === "tool_calls")
        for (const call of event.calls) {
          note(`tool ${call.name} ${JSON.stringify(call.args)}`);
          void hands.run(String(call.args.goal ?? "")).then((result) => {
            note(`tool answered ${result.state} [${result.steps.join("; ")}]`);
            line.results([{ id: call.id, name: call.name, result: { ...result } }]);
          });
        }
      if (event.type === "error") note(`error ${event.message}`);
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 600));
  const start = Date.now();
  let lastLoud = 0;
  for (let i = 0; i * 640 < pcm.length; i += 1) if (pcm.subarray(i * 640, (i + 1) * 640).some((sample) => Math.abs(sample) > 900)) lastLoud = i + 1;
  const endAt = start + lastLoud * 40;
  for (let i = 0; i * 640 < pcm.length; i += 1) {
    const wait = start + i * 40 - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    line.audio(pcm.slice(i * 640, (i + 1) * 640));
  }
  await new Promise((resolve) => setTimeout(resolve, tailMs));
  line.close();
  reflex.stop();
  hands.dispose();
  return { speechMs: lastLoud * 40, page: window.__log.map(({ what, at }) => ({ what, ms: at - endAt })), trace: trace.map(({ what, at }) => ({ what, ms: at - endAt })) };
};
