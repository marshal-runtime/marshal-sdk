import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createVoiceHold, ROOM_AFTER_MS, SHORT_WORD_MS, stillToSay, type HisSound } from "../src/hold-voice.js";

const BLOCK = 40;
const syllables = (at: number, beat: number, loud: number) => loud * Math.max(0.05, Math.abs(Math.sin((at / beat) * Math.PI)));
const theirs = (at: number) => syllables(at, 310, 0.1);
const his = (at: number) => syllables(at, 230, 0.12);

/** The microphone for so long: whether his sound is held at each block. `playing`: his voice, played until the owner is heard; `echo`: how much of it comes back 80 ms later. */
function listen(ms: number, { owner = () => 0, playing = () => 0, echo = 0, room = 0.0005 }: { owner?: (at: number) => number; playing?: (at: number) => number; echo?: number; room?: number }) {
  const hold = createVoiceHold();
  const played: number[] = [];
  const held: number[] = [];
  for (let at = BLOCK; at <= ms; at += BLOCK) {
    const playedRms = held.length > 0 ? 0 : playing(at);
    const micRms = Math.hypot(room, owner(at), echo * (played.at(-2) ?? 0));
    played.push(playedRms);
    if (hold.heard({ micRms, playedRms, at }, at)) held.push(at);
  }
  return { hold, held };
}
const between = (from: number, to: number) => (at: number) => (at >= from && at < to ? theirs(at) : 0);
/** His sound as it comes: a phrase from `from` to `to`, in pieces. */
const phrase = (from: number, to: number, rms = 0.1): HisSound[] => Array.from({ length: (to - from) / BLOCK }, (_, i) => ({ pcm: new ArrayBuffer(0), rms, ms: BLOCK, at: from + i * BLOCK }));

describe("holding his voice while the owner speaks", () => {
  it("is held from their first word, whether he is speaking or not", () => {
    for (const playing of [his, () => 0]) {
      const { held } = listen(7_000, { owner: between(5_000, 5_400), playing });
      assert.ok(held[0]! >= 5_000, String(held[0]!));
      assert.ok(held[0]! <= 5_240, String(held[0]!));
      assert.ok(held.at(-1)! < 5_440, String(held.at(-1)!));
    }
  });

  for (const echo of [0, 0.03])
    it(`is held when both begin to speak in the same moment and rise together (${echo} of his voice coming back)`, () => {
      const both = (at: number) => (at < 5_000 || at >= 6_500 ? syllables(at, 300, 0.12) : 0);
      const { held } = listen(9_000, { owner: (at) => (at >= 6_500 ? syllables(at, 300, 0.1) : 0), playing: both, echo });
      assert.ok(held[0]! >= 6_500, String(held[0]!));
      assert.ok(held[0]! <= 6_900, String(held[0]!));
    });

  for (const echo of [0.03, 0.25, 0.7])
    it(`is not held for his own voice, ${echo} of it coming back through the speakers`, () => {
      assert.deepEqual(listen(20_000, { playing: his, echo }).held, []);
    });

  for (const room of [0.01, 0.03, 0.08])
    it(`is not held for a steady room of ${room}`, () => {
      assert.deepEqual(listen(20_000, { playing: his, room }).held, []);
    });

  it("plays on over a sound that never stops, such as a television, and listens again once it has", () => {
    const hold = createVoiceHold();
    let at = 0;
    let playsOnAt = 0;
    const run = (until: number, loud: boolean, speaking: boolean) => {
      let held = false;
      for (; at < until; at += BLOCK) {
        if (hold.heard({ micRms: loud ? theirs(at) : 0.0005, playedRms: 0, at }, at)) held = true;
        if (speaking && hold.arrived({ pcm: new ArrayBuffer(0), rms: 0.1, ms: BLOCK, at })) playsOnAt = at;
      }
      return held;
    };
    run(3_000, true, false);
    run(12_000, true, true);
    assert.ok(playsOnAt >= 3_000 + ROOM_AFTER_MS, String(playsOnAt));
    assert.ok(playsOnAt < 3_000 + ROOM_AFTER_MS + 200, String(playsOnAt));
    run(14_000, false, false);
    assert.equal(run(14_600, true, false), true);
  });
});

describe("what he still says once they are quiet", () => {
  const more = SHORT_WORD_MS + 500;

  it("is all of it after a short word: he goes on from where he stopped", () => {
    const held = phrase(1_000, 2_000);
    assert.deepEqual(stillToSay(held, { saidMs: SHORT_WORD_MS - BLOCK, ownerAt: 1_500 }), held);
  });

  it("is what he says after all their words, not what he was saying or said into their pause", () => {
    const old = phrase(1_000, 1_800);
    const into = phrase(3_000, 3_600);
    const answer = phrase(5_200, 6_000);
    assert.deepEqual(stillToSay([...old, ...into, ...answer], { saidMs: more, ownerAt: 5_000 }), answer);
    assert.deepEqual(stillToSay([...old, ...into], { saidMs: more, ownerAt: 5_000 }), []);
  });

  it("keeps an answer he began just before their last sound", () => {
    const answer = phrase(4_800, 6_000);
    assert.deepEqual(stillToSay([...phrase(3_000, 3_400), ...answer], { saidMs: more, ownerAt: 5_000 }), answer);
  });

  it("begins at his next phrase when he was in the middle of one as they ended, and there when he makes no pause", () => {
    const middle = phrase(4_000, 5_400);
    const next = phrase(5_640, 6_400);
    assert.deepEqual(stillToSay([...middle, ...phrase(5_400, 5_640, 0), ...next], { saidMs: more, ownerAt: 5_000 }), next);
    assert.deepEqual(stillToSay(middle, { saidMs: more, ownerAt: 5_000 }), middle.filter((piece) => piece.at > 5_000));
  });
});
