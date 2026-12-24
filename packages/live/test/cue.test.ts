import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { cueSound } from "../src/cue.js";
import { openLine, type LiveSocket } from "../src/line.js";
import { bytesFromBase64 } from "../src/pcm.js";

const CUE = cueSound();
const BLOCK_MS = 40;

/** A Duplex line that has just shown a card and begins its cue; the clock moves only when told to. Each block of the microphone's carries its own number. */
async function startCue(t: TestContext, before: "quiet" | "noise" = "quiet") {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  const sent: Int16Array[] = [];
  let shown = 0;
  const words: string[] = [];
  const socket: LiveSocket = {
    readyState: 1,
    binaryType: "arraybuffer",
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send(data) {
      const message = JSON.parse(String(data)) as { event_type: string; data?: string };
      if (message.event_type === "input.audio.append") sent.push(new Int16Array(bytesFromBase64(message.data ?? "")));
      else if (message.data) shown += 1;
    },
    close() {},
  };
  const opening = openLine({
    ticket: { protocol: "interactions", model: "m", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 },
    createSocket: () => socket,
    onEvent: (event) => void (event.type === "transcript" && words.push(event.text)),
    onDrop() {},
    drawNote: () => "card",
  });
  const receive = (message: Record<string, unknown>) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  const line = await opening;
  let number = 0;
  /** The microphone for this long. Returns the numbers of its loud blocks. */
  const mic = (ms: number, loud = false): number[] => {
    const numbers: number[] = [];
    for (let at = 0; at < ms; at += BLOCK_MS) {
      const block = new Int16Array(640).fill(loud ? 4_000 : 1);
      block[1] = number += 1;
      if (loud) numbers.push(number);
      line.audio(block);
      t.mock.timers.tick(BLOCK_MS);
    }
    return numbers;
  };
  const heard = (text: string, transcript_id: string) => {
    receive({ event_type: "output.transcript.start", transcript_id, source: "user" });
    receive({ event_type: "output.transcript.delta", transcript_id, text });
  };
  mic(1_000, before === "noise");
  line.tell("The shop is read.");
  await Promise.resolve();
  await Promise.resolve();
  const isCue = (block: Int16Array) => block.length > 1 && CUE.some((_, at) => at % 640 === 0 && block.length <= 640 && block.every((sample, index) => sample === CUE[at + index]));
  if (before === "noise") mic(11_000, true);
  const from = sent.length;
  return { mic, heard, words, cueBlocks: () => sent.slice(from).filter(isCue).length, cards: () => shown, took: (numbers: number[]) => numbers.filter((one) => sent.some((block) => block[1] === one && (block[0] === 4_000 || block[0] === 1))) };
}

test("an owner who starts to speak during the cue is heard from the first word, and the cue stops", async (t) => {
  for (const after of [320, 1_000]) {
    const it = await startCue(t);
    it.mic(after);
    const theirs = it.mic(2_000, true);
    assert.deepEqual(it.took(theirs), theirs);
    assert.ok(it.cueBlocks() * BLOCK_MS <= after + 200, String(it.cueBlocks()));
    t.mock.timers.reset();
  }
});

test("a click does not stop the cue", async (t) => {
  const it = await startCue(t);
  it.mic(400);
  it.mic(BLOCK_MS, true);
  it.mic(2_000);
  assert.equal(it.cueBlocks(), Math.ceil(CUE.length / 640));
});

test("in a room that was never quiet the cue is played whole", async (t) => {
  const it = await startCue(t, "noise");
  it.mic(4_000, true);
  assert.equal(it.cueBlocks(), Math.ceil(CUE.length / 640));
});

test("words of theirs that begin once they cut the cue off are theirs", async (t) => {
  const it = await startCue(t);
  it.mic(320);
  it.mic(600, true);
  it.heard("What does it cost?", "a");
  assert.deepEqual(it.words, ["What does it cost?"]);
});

test("words of theirs right after a whole cue are theirs, and the cue's own are not", async (t) => {
  const it = await startCue(t);
  it.mic(1_600);
  it.heard("New card. Go ahead.", "a");
  it.mic(400, true);
  it.heard("What does it cost?", "b");
  assert.deepEqual(it.words, ["What does it cost?"]);
});

test("a sound that cut the cue off and brought no words gives the card its cue again", async (t) => {
  const it = await startCue(t);
  it.mic(320);
  it.mic(200, true);
  const cut = it.cueBlocks();
  it.mic(5_000);
  assert.ok(it.cueBlocks() >= cut + Math.ceil(CUE.length / 640), String(it.cueBlocks()));
});
