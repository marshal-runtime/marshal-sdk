import assert from "node:assert/strict";
import { test } from "node:test";
import { createVoicePlayer } from "../src/voice-player.js";

const RATE = 24_000;
/** 40 ms of one level. */
const piece = (level: number): ArrayBuffer => new Int16Array(960).fill(level).buffer;
const VOICE = piece(4_000);
const SILENCE = piece(3);

/** Speakers whose clock the test moves. `heard`: when each piece starts, and whether it was voice. */
function speakers() {
  const heard: { at: number; voice: boolean }[] = [];
  let stopped = 0;
  const context = {
    currentTime: 0,
    destination: {},
    createBuffer: (_channels: number, length: number, rate: number) => {
      const samples = new Float32Array(length);
      return { duration: length / rate, getChannelData: () => samples, samples };
    },
    createBufferSource: () => {
      const node = { buffer: null as { samples: Float32Array } | null, onended: null, connect() {}, stop: () => void (stopped += 1), start: (at: number) => void heard.push({ at, voice: (node.buffer?.samples[0] ?? 0) > 0.01 }) };
      return node;
    },
  };
  return { context, heard, stopped: () => stopped, player: createVoicePlayer(context as unknown as AudioContext) };
}
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual} is not ${expected}`);

test("every piece is handed to the speakers as it comes, end to end", () => {
  const { heard, player } = speakers();
  for (let count = 0; count < 50; count += 1) player.play(VOICE, RATE);
  assert.equal(heard.length, 50);
  heard.forEach(({ at }, index) => near(at, 0.05 + index * 0.04));
  near(player.behindMs() / 1_000, 2.05);
});

test("a voice that is seconds ahead catches up on silence, and no voice is left out", () => {
  const { context, heard, player } = speakers();
  // 3 s of voice at once, then silence and voice in real time.
  for (let count = 0; count < 75; count += 1) player.play(VOICE, RATE);
  const live = (pcm: ArrayBuffer, count: number) => {
    for (let index = 0; index < count; index += 1) {
      context.currentTime += 0.04;
      player.play(pcm, RATE);
    }
  };
  live(SILENCE, 100);
  assert.ok(player.behindMs() <= 300, String(player.behindMs()));
  live(VOICE, 25);
  assert.equal(heard.filter(({ voice }) => voice).length, 100);
  heard.slice(1).forEach(({ at }, index) => assert.ok(at >= heard[index]!.at + 0.0399, "two pieces at once"));
});

test("a voice in real time keeps all of its silence", () => {
  const { context, heard, player } = speakers();
  for (let count = 0; count < 200; count += 1) {
    player.play(count % 50 < 25 ? VOICE : SILENCE, RATE);
    context.currentTime += 0.04;
  }
  assert.equal(heard.length, 200);
});

test("silence that still plays does not count as voice", () => {
  const { context, player } = speakers();
  player.play(VOICE, RATE);
  assert.equal(player.playing(), true);
  context.currentTime = 0.1;
  player.play(SILENCE, RATE);
  assert.equal(player.playing(), false);
});
