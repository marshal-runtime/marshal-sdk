import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { LiveCall } from "../src/call.js";
import type { LiveSocket } from "../src/line.js";

type Message = Record<string, any>;
const sound = (level: number, samples: number) => Int16Array.from({ length: samples }, (_, at) => (at % 8 < 4 ? level : -level));
const VOICE = Buffer.from(sound(9_000, 960).buffer).toString("base64");
const QUIET = Buffer.from(sound(0, 960).buffer).toString("base64");
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

/** A Duplex call with the rule on. Every step is 40 ms: a block from the microphone and one of the voice. */
async function startCall(notOverThem = true) {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const sent: Message[] = [];
  const played: number[] = [];
  const socket: LiveSocket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send: (data) => void sent.push(JSON.parse(data)), close: () => {} };
  const receive = (message: Message) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
  let mic: (pcm: Int16Array) => void = () => {};
  const notes: string[] = [];
  const call = new LiveCall({
    ticket: async () => ({ protocol: "interactions", model: "model", socketUrl: "wss://line.test", token: "t", interactionId: "i", inputRate: 16_000, outputRate: 24_000 }),
    audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: (pcm) => void (new Int16Array(pcm)[0] && played.push(Date.now())), flush: () => {}, stop: () => {} }),
    socket: () => socket,
    reopen: false,
    notOverThem,
    drawNote: (words) => void notes.push(words),
  });
  const started = call.start();
  await settle();
  socket.onopen?.({} as Event);
  receive({ event_type: "interaction.connected" });
  await started;
  let said = 0;
  const words = (source: "user" | "model", text: string) => {
    const transcript_id = `t${(said += 1)}`;
    receive({ event_type: "output.transcript.start", transcript_id, source });
    receive({ event_type: "output.transcript.delta", transcript_id, text });
    receive({ event_type: "output.transcript.stop", transcript_id });
  };
  /** For this long: how loud the microphone is, whether the voice sounds, and a word of theirs every 400 ms. */
  const go = async (ms: number, { room = 0, voice = false, talks = false }: { room?: number | ((at: number) => number); voice?: boolean; talks?: boolean } = {}) => {
    for (let at = 0; at < ms; at += 40) {
      // Speech falls between the syllables.
      const level = talks ? (at % 240 < 160 ? 6_000 : 40) : 0;
      mic(sound(Math.max(level, typeof room === "function" ? room(at) : room), 640));
      if (talks && at % 400 === 0) words("user", " word");
      receive({ event_type: "output.audio.append", data: voice ? VOICE : QUIET });
      await settle();
      mock.timers.tick(40);
    }
  };
  return { call, hear: (pcm: Int16Array) => mic(pcm), go, words, notes, played, now: () => Date.now(), lines: () => call.getState().lines.filter(({ who }) => who === "agent").map(({ text }) => text), done: () => (call.end(), mock.timers.reset()) };
}

test("a word said over them is dropped, kept off the screen, and told to the agent", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  it.words("model", "Mhm.");
  await it.go(320, { talks: true, voice: true });
  await it.go(6_000, { talks: true });
  await it.go(3_000);
  assert.deepEqual(it.played, []);
  assert.deepEqual(it.lines(), []);
  assert.equal(it.notes.length, 1);
  assert.match(it.notes[0] ?? "", /Context only[^]*Mhm\./);
  it.done();
});

test("without the rule it is played, as before", async () => {
  const it = await startCall(false);
  await it.go(3_000, { talks: true });
  it.words("model", "Mhm.");
  await it.go(320, { talks: true, voice: true });
  assert.equal(it.played.length, 8);
  assert.deepEqual(it.lines(), ["Mhm."]);
  it.done();
});

test("an answer that starts on their last word is played whole once they stop", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  it.words("model", "Eleven thousand.");
  await it.go(200, { talks: true, voice: true });
  await it.go(2_000, { voice: true });
  await it.go(1_000);
  assert.equal(it.played.length, 55, "nothing of it is lost");
  assert.deepEqual(it.lines(), ["Eleven thousand."]);
  assert.deepEqual(it.notes, []);
  it.done();
});

test("a short answer that is over before they are known to have stopped is still played", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  const from = it.now();
  await it.go(80, { talks: true, voice: true });
  await it.go(240, { voice: true });
  await it.go(2_000);
  assert.equal(it.played.length, 8);
  assert.ok((it.played[0] ?? 0) - from <= 900, `it came ${(it.played[0] ?? 0) - from} ms late`);
  it.done();
});

test("an answer after they stopped is not held, not even in a loud fan", async () => {
  for (const room of [0, 2_500]) {
    const it = await startCall();
    await it.go(4_000, { talks: true, room });
    await it.go(800, { room });
    const from = it.now();
    await it.go(1_000, { voice: true, room });
    assert.equal(it.played[0], from, `a room of ${room}`);
    assert.equal(it.played.length, 25);
    it.done();
  }
});

test("a clatter without words holds an answer for a moment and never drops it", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  const clatter = (at: number) => (at % 200 < 80 ? 7_000 : 30);
  await it.go(700, { room: clatter });
  const from = it.now();
  await it.go(2_000, { voice: true, room: clatter });
  await it.go(1_000, { room: clatter });
  assert.equal(it.played.length, 50);
  assert.ok((it.played[0] ?? 0) - from <= 700, `it came ${(it.played[0] ?? 0) - from} ms late`);
  it.done();
});

test("a voice that is being heard goes on when they start to talk: giving way is the line's part", async () => {
  const it = await startCall();
  await it.go(1_000, { voice: true });
  await it.go(1_000, { voice: true, talks: true });
  assert.equal(it.played.length, 50);
  it.done();
});

test("they are heard as well in long microphone blocks, where a short syllable shares its block with a pause", async () => {
  const it = await startCall();
  await it.go(3_000, { talks: true });
  const block = new Int16Array(1_600);
  block.set(sound(380, 640));
  for (let at = 0; at < 1_000; at += 100) {
    it.hear(block);
    if (at % 400 === 0) it.words("user", " word");
    await settle();
    mock.timers.tick(100);
  }
  it.words("model", "Mhm.");
  await it.go(320, { voice: true });
  assert.deepEqual(it.played, []);
  it.done();
});
