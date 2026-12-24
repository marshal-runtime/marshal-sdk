import assert from "node:assert/strict";
import { mock, test, type TestContext } from "node:test";
import { createVoicePlayer } from "../src/voice-player.js";

const RATE = 24_000;
/** 40 ms of one level. */
const piece = (level: number): ArrayBuffer => new Int16Array(960).fill(level).buffer;
const VOICE = piece(4_000);
const SILENCE = piece(3);

/** Speakers on the test's clock. `heard`: when each piece starts, and whether it was voice. */
function speakers(t: TestContext) {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  t.after(() => mock.timers.reset());
  const heard: { at: number; voice: boolean }[] = [];
  const player = createVoicePlayer({ now: Date.now, start: (pcm, _rate, at) => void heard.push({ at, voice: new Int16Array(pcm)[0]! > 250 }), drop: () => {} });
  return { heard, player };
}

test("a voice that comes all at once is heard end to end, and at most a quarter second of it is handed on early", (t) => {
  const { heard, player } = speakers(t);
  for (let count = 0; count < 50; count += 1) player.play(VOICE, RATE, true);
  assert.equal(player.behindMs(), 2_050);
  assert.ok(heard.length <= 7, String(heard.length));
  for (let at = 0; at < 2_100; at += 10) mock.timers.tick(10);
  assert.deepEqual(heard.map(({ at }) => at), Array.from({ length: 50 }, (_, index) => 1_050 + index * 40));
});

test("a Duplex voice that is seconds ahead catches up in its next pause, and no word is left out", (t) => {
  const { heard, player } = speakers(t);
  for (let count = 0; count < 75; count += 1) player.play(VOICE, RATE, true);
  const live = (pcm: ArrayBuffer, count: number) => {
    for (let index = 0; index < count; index += 1) {
      mock.timers.tick(40);
      player.play(pcm, RATE, true);
    }
  };
  live(SILENCE, 100);
  assert.ok(player.behindMs() <= 600, String(player.behindMs()));
  live(VOICE, 25);
  for (let at = 0; at < 1_000; at += 20) mock.timers.tick(20);
  assert.equal(heard.filter(({ voice }) => voice).length, 100);
  heard.slice(1).forEach(({ at }, index) => assert.ok(at >= heard[index]!.at + 39.9, "two pieces at once"));
});

test("silence that still plays does not count as voice", (t) => {
  const { player } = speakers(t);
  player.play(VOICE, RATE, true);
  assert.equal(player.playing(), true);
  mock.timers.tick(100);
  player.play(SILENCE, RATE, true);
  assert.equal(player.playing(), false);
});
