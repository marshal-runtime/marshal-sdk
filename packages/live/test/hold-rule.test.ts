import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { createVoiceHold, ROOM_AFTER_MS, SHORT_WORD_MS, stillToSay, WAITS_MS, WORDLESS_MS, type HisSound } from "../src/hold-voice.js";

const BLOCK = 40;
const syllables = (at: number, beat: number, loud: number) => loud * Math.max(0.05, Math.abs(Math.sin((at / beat) * Math.PI)));
const theirs = (at: number) => syllables(at, 310, 0.1);
const his = (at: number) => syllables(at, 230, 0.12);

/** The microphone for so long: whether his sound is held at each block. `playing`: his voice, played until the owner is heard; `echo`: how much of it comes back 80 ms later. */
function listen(ms: number, { owner = () => 0, playing = () => 0, echo = 0, room = 0.0005 }: { owner?: (at: number) => number; playing?: (at: number) => number; echo?: number | ((at: number) => number); room?: number }) {
  const hold = createVoiceHold();
  const played: number[] = [];
  const held: number[] = [];
  for (let at = BLOCK; at <= ms; at += BLOCK) {
    const playedRms = held.length > 0 ? 0 : playing(at);
    const micRms = Math.hypot(room, owner(at), (typeof echo === "number" ? echo : echo(at)) * (played.at(-2) ?? 0));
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

  it("is held at once for an owner speaking softly once less of his voice comes back than before", () => {
    const { held } = listen(26_500, { owner: (at) => (at >= 25_000 ? 0.4 * theirs(at) : 0), playing: his, echo: (at) => (at < 10_000 ? 0.7 : 0.03) });
    assert.ok(held[0]! >= 25_000, String(held[0]!));
    assert.ok(held[0]! <= 25_320, String(held[0]!));
  });

  it("stops being held for his own voice within a few tries when far more of it comes back than before, as when the headphones come off", () => {
    const loud = (at: number) => syllables(at, 230, 0.4);
    const hold = createVoiceHold();
    const played: number[] = [];
    let quietUntil = 0;
    let lastHeldAt = 0;
    for (let at = BLOCK; at <= 60_000; at += BLOCK) {
      const playedRms = at < quietUntil ? 0 : loud(at);
      const micRms = Math.hypot(0.0005, (at < 20_000 ? 0 : 0.2) * (played.at(-2) ?? 0));
      played.push(playedRms);
      if (hold.heard({ micRms, playedRms, at }, at)) {
        lastHeldAt = at;
        quietUntil = at + WAITS_MS;
      } else if (at >= quietUntil) hold.over([]);
    }
    assert.ok(lastHeldAt > 20_000, String(lastHeldAt));
    assert.ok(lastHeldAt < 35_000, String(lastHeldAt));
  });

  for (const echo of [0, 0.03])
    it(`is held for an owner speaking softly after a long tapping he talked over, which held him once (${echo} of his voice coming back)`, () => {
      const tapping = (at: number) => (at >= 10_000 && at < 50_000 && at % 400 < 160 ? 0.05 : 0);
      const hold = createVoiceHold();
      const played: number[] = [];
      const heldFrom: number[] = [];
      let quietUntil = 0;
      for (let at = BLOCK; at <= 53_000; at += BLOCK) {
        const playedRms = at < quietUntil ? 0 : his(at);
        const micRms = Math.hypot(0.0005, tapping(at), at >= 50_000 ? 0.5 * theirs(at) : 0, echo * (played.at(-2) ?? 0));
        played.push(playedRms);
        // Their first words are written down about a second after they begin.
        if (at >= 50_900 && at % 400 === 0) hold.words(at);
        if (hold.heard({ micRms, playedRms, at }, at)) {
          if (at >= quietUntil) heldFrom.push(at);
          quietUntil = at + WAITS_MS;
        } else if (hold.wordless(at)) {
          quietUntil = 0;
          hold.over([]);
        } else if (at >= quietUntil) hold.over([]);
      }
      assert.equal(heldFrom.length, 2, String(heldFrom));
      assert.ok(heldFrom[0]! < 10_400, String(heldFrom[0]!));
      assert.ok(heldFrom[1]! >= 50_900, String(heldFrom[1]!));
      assert.ok(heldFrom[1]! <= 51_500, String(heldFrom[1]!));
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

describe("a sound with no words is not the owner", () => {
  /** A knock of 160 ms every 400 ms. */
  const knocks = (at: number) => (at % 400 < 160 ? 0.15 : 0.0005);
  /** The microphone from 0 for so long, with `words` at these times: the blocks at which he is held, and when he goes on over the sound. */
  function room(ms: number, sound: (at: number) => number, words: (at: number) => boolean) {
    const hold = createVoiceHold();
    const held: number[] = [];
    const wentOn: number[] = [];
    for (let at = BLOCK; at <= ms; at += BLOCK) {
      if (words(at)) hold.words(at);
      if (hold.heard({ micRms: sound(at), playedRms: 0, at }, at)) held.push(at);
      if (hold.wordless(at)) {
        wentOn.push(at);
        hold.over([]);
      }
    }
    return { held, wentOn };
  }

  it("holds him only until it is clear that a clatter has none, and not again while it lasts", () => {
    const { held, wentOn } = room(20_000, knocks, () => false);
    assert.equal(wentOn.length, 1);
    assert.ok(wentOn[0]! <= held[0]! + WORDLESS_MS + 400);
    assert.ok(held.at(-1)! <= wentOn[0]!);
  });

  it("holds him through all of what the owner says, however long, while their words keep coming", () => {
    const { held, wentOn } = room(12_000, between(1_000, 12_000), (at) => at >= 2_000 && at % 1_000 === 0);
    assert.deepEqual(wentOn, []);
    assert.ok(held.at(-1)! > 11_800);
  });

  it("gives what they say after a pause as long to be written down as their first words", () => {
    const parts = (at: number) => between(1_000, 1_400)(at) || between(2_900, 5_000)(at);
    const { held, wentOn } = room(5_000, parts, (at) => at === 1_800 || (at >= 3_800 && at % 1_000 === 0));
    assert.deepEqual(wentOn, []);
    assert.ok(held.some((at) => at > 2_900 && at < 3_100));
  });

  it("waits out the whole quiet after a word that was never written down", () => {
    assert.deepEqual(room(6_000, between(1_000, 1_300), () => false).wentOn, []);
  });

  it("takes words that are written down late for those of the question, not of a click since then", () => {
    const answer = phrase(2_200, 5_000);
    const hold = createVoiceHold();
    for (let at = BLOCK; at <= 4_400; at += BLOCK) {
      if (at === 3_400) hold.words(at);
      hold.heard({ micRms: between(1_000, 1_800)(at) || (at === 2_800 ? 0.2 : 0.0005), playedRms: 0, at }, at);
      assert.equal(hold.wordless(at), false);
    }
    assert.deepEqual(hold.over([...phrase(1_000, 1_400), ...answer]), answer);
  });

  it("listens again at once when words come over the clatter, and once it has been quiet", () => {
    const over = room(9_000, (at) => Math.max(knocks(at), between(6_000, 9_000)(at)), (at) => at === 6_600);
    assert.ok(over.held.find((at) => at > 5_000)! <= 6_800);
    const after = room(12_000, (at) => (at < 6_000 ? knocks(at) : between(6_000 + WAITS_MS + 1_000, 12_000)(at) || 0.0005), () => false);
    assert.ok(after.held.find((at) => at > 6_000)! <= 6_000 + WAITS_MS + 1_240);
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
