import assert from "node:assert/strict";
import { mock, test } from "node:test";

import { LiveCall } from "../src/call.js";
import type { LiveSocket } from "../src/line.js";
import { catchUp } from "../src/pcm.js";
import { createWebAudio } from "../src/web-audio.js";

const RATE = 24_000;
const PIECE_MS = 100;
/** One piece of the voice: the level tells which one it is. */
const piece = (level: number) => Int16Array.from({ length: (RATE * PIECE_MS) / 1_000 }, (_, at) => (at % 2 ? level : -level)).buffer;
const settle = async () => {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
};

/** The page's speakers on a clock of their own: what was started, when, and what was stopped before its end. */
async function speakers() {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const started: { level: number; at: number }[] = [];
  let stops = 0;
  class Context {
    sampleRate = 48_000;
    destination = {};
    audioWorklet = { addModule: async () => {} };
    get currentTime() {
      return Date.now() / 1_000;
    }
    resume = async () => {};
    close = async () => {};
    createMediaStreamSource = () => ({ connect: () => {} });
    createBuffer = (_: number, length: number, rate: number) => {
      const samples = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => samples };
    };
    createBufferSource = () => {
      const node = {
        buffer: null as { getChannelData(): Float32Array } | null,
        onended: null,
        connect: () => {},
        start: (at: number) => void started.push({ level: Math.round(Math.abs(node.buffer!.getChannelData()[0]!) * 32_768), at }),
        stop: () => void (stops += 1),
      };
      return node;
    };
  }
  const before = { AudioContext: globalThis.AudioContext, AudioWorkletNode: globalThis.AudioWorkletNode };
  Object.assign(globalThis, { AudioContext: Context, AudioWorkletNode: class { port = { onmessage: null }; } });
  const web = createWebAudio({ tapUrl: "tap.js", microphone: async () => ({ getTracks: () => [], getAudioTracks: () => [] }) as unknown as MediaStream });
  await web.start(() => {});
  return { web, started, stops: () => stops, done: () => (web.stop(), mock.timers.reset(), Object.assign(globalThis, before)) };
}

test("a Duplex voice that piles up loses the inside of its pauses, and none of its words or what is next to them", async () => {
  const { web, started, stops, done } = await speakers();
  // Ten seconds of it at once: after each word a pause of four pieces.
  const words = Array.from({ length: 20 }, (_, index) => 3_000 + index);
  for (const word of words) {
    web.play(piece(word), RATE, true);
    for (let pause = 0; pause < 4; pause += 1) web.play(piece(20), RATE, true);
  }
  for (let at = 0; at < 11_000; at += 20) mock.timers.tick(20);
  assert.deepEqual(started.filter(({ level }) => level > 20).map(({ level }) => level), words);
  const quiet = started.filter(({ level }) => level === 20).length;
  assert.ok(quiet >= 2 * words.length && quiet <= 2 * words.length + 4, `${quiet} pieces of pause`);
  assert.equal(stops(), 0);
  done();
});

test("a Duplex voice in step with the clock is played whole, its silence too", async () => {
  const { web, started, done } = await speakers();
  for (let index = 0; index < 40; index += 1) {
    web.play(piece(index % 2 ? 20 : 3_000), RATE, true);
    mock.timers.tick(PIECE_MS);
  }
  assert.equal(started.length, 40);
  done();
});

test("the voice of a model that speaks in turns keeps every pause, however far ahead it comes", async () => {
  const { web, started, done } = await speakers();
  for (let index = 0; index < 40; index += 1) web.play(piece(index % 2 ? 20 : 3_000), RATE);
  for (let at = 0; at < 5_000; at += 20) mock.timers.tick(20);
  assert.equal(started.length, 40);
  done();
});

test("only the inside of a pause goes, oldest first, and only until the voice has caught up", () => {
  const sound = (silent: boolean, id: number) => ({ silent, ms: 100, id });
  const waiting = [false, true, true, true, true, false, true, false].map(sound);
  assert.deepEqual(catchUp(waiting).map(({ id }) => id), [0, 1, 4, 5, 6, 7]);
  assert.deepEqual(catchUp(waiting.slice(0, 4)).map(({ id }) => id), [0, 1, 3]);
  assert.equal(catchUp(waiting.slice(0, 2)).length, 2);
});

for (const [protocol, realtime] of [["interactions", true], ["bidi", false]] as const)
  test(`on ${protocol} the player is told whether the voice is in step with the microphone, and the person's voice cuts nothing`, async () => {
    const played: (boolean | undefined)[] = [];
    let flushed = 0;
    let mic: (pcm: Int16Array) => void = () => {};
    const socket: LiveSocket = { readyState: 1, binaryType: "arraybuffer", onopen: null, onmessage: null, onclose: null, onerror: null, send: () => {}, close: () => {} };
    const receive = (message: object) => socket.onmessage?.({ data: JSON.stringify(message) } as MessageEvent);
    const call = new LiveCall({
      ticket: async () => ({ protocol, model: "model", socketUrl: "wss://line.test", token: "t", ...(realtime ? { interactionId: "i" } : {}), inputRate: 16_000, outputRate: RATE }),
      audio: () => ({ start: async (onBlock) => void (mic = onBlock), play: (_pcm, _rate, inStep) => void played.push(inStep), flush: () => void (flushed += 1), stop: () => {} }),
      socket: () => socket,
      reopen: false,
    });
    const started = call.start();
    await settle();
    socket.onopen?.({} as Event);
    receive(realtime ? { event_type: "interaction.connected" } : { setupComplete: {} });
    await started;
    const data = Buffer.from(piece(9_000)).toString("base64");
    for (let index = 0; index < 10; index += 1) {
      mic(new Int16Array(piece(9_000)));
      receive(realtime ? { event_type: "output.audio.append", data } : { serverContent: { modelTurn: { parts: [{ inlineData: { data } }] } } });
      await settle();
    }
    assert.deepEqual(played, Array.from({ length: 10 }, () => realtime));
    assert.equal(flushed, 0);
    call.end();
  });
